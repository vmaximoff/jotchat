// js/core/protocol.js — Протокол визиток, сообщений и конвертов JotChat
(function() {
  window.JotChat = window.JotChat || {};

  var CARD_PREFIX = 'JOTCHAT_CARD:';
  var TRANSFER_PREFIX = 'JOTCHAT_SECRET:';

  function utf8ToB64(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function b64ToUtf8(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  // Генерация уникального имени файла в облаке: <timestamp_ms>_<random_hex>.json
  function generateEnvelopeFilename() {
    var rand = new Uint8Array(6);
    crypto.getRandomValues(rand);
    var hex = Array.from(rand).map(function(b) { return b.toString(16).padStart(2, '0'); }).join('');
    return Date.now() + '_' + hex + '.json';
  }

  // Генерация случайного имени изолированного канала для новой визитки
  function generateChannelPath() {
    var rand = new Uint8Array(4);
    crypto.getRandomValues(rand);
    var hex = Array.from(rand).map(function(b) { return b.toString(16).padStart(2, '0'); }).join('');
    return 'inbox/ch_' + hex;
  }

  // 1. Создание нового профиля пользователя с нуля
  async function createProfile(nickname, displayName, hubConfig) {
    var keys = await window.JotChat.Crypto.generateIdentityKeys();
    var cleanNick = nickname.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
    var hubTag = hubConfig.provider === 'github'
      ? (hubConfig.owner + '/' + hubConfig.repo)
      : (hubConfig.provider + '-hub');

    var profile = {
      id: 'me',
      addr: cleanNick + '@' + hubTag,
      name: displayName.trim() || cleanNick,
      encPubKey: keys.encPubB64,
      encPrivJwk: keys.encPrivJwk,
      signPubKey: keys.signPubB64,
      signPrivJwk: keys.signPrivJwk,
      myHub: hubConfig,        // Полные права (чтение, запись, удаление старше 7 дней)
      publicHub: hubConfig,    // Реквизиты для визитки (можно указать отдельный write-only токен)
      createdAt: Date.now()
    };

    await window.JotChat.DB.saveProfile(profile);
    return profile;
  }

   // Стандартный заголовок SPKI для P-256 (36 символов Base64), который можно не дублировать в QR
  var P256_SPKI_PREFIX = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE';

  function stripSpkiPrefix(b64) {
    return (b64 && b64.indexOf(P256_SPKI_PREFIX) === 0)
      ? b64.slice(P256_SPKI_PREFIX.length)
      : b64;
  }

  function restoreSpkiPrefix(shortB64) {
    if (!shortB64) return null;
    return shortB64.length === 88 ? (P256_SPKI_PREFIX + shortB64) : shortB64;
  }

  // 2. Генерация компактной публичной визитки (JOTCHAT_CARD:...) — ~350-450 байт, легко влезает в QR
  function buildContactCard(profile, customChannelPath) {
    var srcHub = profile.publicHub || profile.myHub || {};
    var channel = customChannelPath || generateChannelPath();

    // Упаковываем реквизиты облака в компактный массив: [provider, inboxPath, ...credentials]
    var compactHub = [srcHub.provider, channel];
    if (srcHub.provider === 'dropbox') {
      if (srcHub.accessToken && !srcHub.refreshToken) {
        compactHub.push('w', srcHub.accessToken); // Write-only токен
      } else {
        compactHub.push('r', srcHub.appKey, srcHub.refreshToken); // PKCE Refresh
      }
    } else if (srcHub.provider === 'yandex') {
      compactHub.push(srcHub.token, srcHub.proxy || '');
    } else if (srcHub.provider === 'github') {
      compactHub.push(srcHub.owner, srcHub.repo, srcHub.token);
    }

    var cardObj = {
      v: 2,
      a: profile.addr,
      n: profile.name,
      e: stripSpkiPrefix(profile.encPubKey),
      s: stripSpkiPrefix(profile.signPubKey),
      h: compactHub
    };
    return CARD_PREFIX + utf8ToB64(JSON.stringify(cardObj));
  }

  // 3. Парсинг входящей визитки (поддерживает компактную v2 и старую v1)
  function parseContactCard(rawString) {
    var clean = (rawString || '').trim();
    if (clean.indexOf(CARD_PREFIX) !== 0) {
      throw new Error('Неверный формат визитки (ожидается JOTCHAT_CARD:...)');
    }
    var jsonStr = b64ToUtf8(clean.slice(CARD_PREFIX.length));
    var card = JSON.parse(jsonStr);

    // Компактный формат v2
    if (card.v === 2 && Array.isArray(card.h)) {
      var hArr = card.h;
      var prov = hArr[0];
      var hubObj = { provider: prov, inboxPath: hArr[1] || 'inbox' };

      if (prov === 'dropbox') {
        if (hArr[2] === 'w') {
          hubObj.accessToken = hArr[3];
        } else {
          hubObj.appKey = hArr[3];
          hubObj.refreshToken = hArr[4];
        }
      } else if (prov === 'yandex') {
        hubObj.token = hArr[2];
        if (hArr[3]) hubObj.proxy = hArr[3];
      } else if (prov === 'github') {
        hubObj.owner = hArr[2];
        hubObj.repo = hArr[3];
        hubObj.token = hArr[4];
      }

      if (!card.a || !card.e || !prov) {
        throw new Error('Визитка v2 повреждена');
      }

      return {
        addr: card.a,
        name: card.n || card.a.split('@')[0],
        encPubKey: restoreSpkiPrefix(card.e),
        signPubKey: restoreSpkiPrefix(card.s),
        hub: hubObj,
        addedAt: Date.now()
      };
    }

    // Обратная совместимость со старым форматом v1
    if (!card.addr || !card.encPubKey || !card.hub || !card.hub.provider) {
      throw new Error('Визитка повреждена или не содержит реквизитов облака');
    }
    return {
      addr: card.addr,
      name: card.name || card.addr.split('@')[0],
      encPubKey: card.encPubKey,
      signPubKey: card.signPubKey || null,
      hub: card.hub,
      addedAt: Date.now()
    };
  }


  // 4. Компактный экспорт/импорт приватных ключей профиля (сжимает JWK в ~3 раза)
  function exportSecretIdentity(profile) {
    var compact = {
      v: 2,
      a: profile.addr,
      n: profile.name,
      ep: profile.encPubKey,
      ed: profile.encPrivJwk.d, // Приватный скаляр d (43 символа)
      ex: profile.encPrivJwk.x,
      ey: profile.encPrivJwk.y,
      sp: profile.signPubKey,
      sd: profile.signPrivJwk.d,
      sx: profile.signPrivJwk.x,
      sy: profile.signPrivJwk.y,
      mh: profile.myHub,
      ph: profile.publicHub
    };
    return TRANSFER_PREFIX + utf8ToB64(JSON.stringify(compact));
  }

  async function importSecretIdentity(rawString) {
    var clean = (rawString || '').replace(/\s+/g, '').trim();
    if (clean.indexOf(TRANSFER_PREFIX) !== 0) {
      throw new Error('Неверный формат секретного ключа профиля');
    }
    var obj = JSON.parse(b64ToUtf8(clean.slice(TRANSFER_PREFIX.length)));
    var profile;

    if (obj.v === 2 && obj.ed && obj.sd) {
      profile = {
        id: 'me',
        addr: obj.a,
        name: obj.n,
        encPubKey: obj.ep,
        encPrivJwk: {
          kty: 'EC', crv: 'P-256', ext: true,
          key_ops: ['deriveKey'],
          d: obj.ed, x: obj.ex, y: obj.ey
        },
        signPubKey: obj.sp,
        signPrivJwk: {
          kty: 'EC', crv: 'P-256', ext: true,
          key_ops: ['sign'],
          d: obj.sd, x: obj.sx, y: obj.sy
        },
        myHub: obj.mh,
        publicHub: obj.ph || obj.mh,
        createdAt: Date.now()
      };
    } else {
      // Обратная совместимость со старым длинным форматом v1
      if (!obj.encPrivJwk || !obj.signPrivJwk || !obj.addr) {
        throw new Error('Секретный ключ повреждён или вставлен не полностью');
      }
      profile = obj;
    }

    await window.JotChat.DB.saveProfile(profile);
    return profile;
  }




  
  // 5. Подготовка пакета для отправки (возвращает [задача_получателю, задача_себе])
  async function prepareOutgoingPackets(myProfile, recipientContact, payloadData) {
    var Crypto = window.JotChat.Crypto;
    var msgId = 'msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    var sentAt = Date.now();

    // Базовое сообщение для собеседника
    var messageForRecipient = {
      id: msgId,
      from: myProfile.addr,
      fromName: myProfile.name,
      to: recipientContact.addr,
      type: payloadData.type || 'text',
      text: payloadData.text || '',
      replyTo: payloadData.replyTo || null,
      msgIds: payloadData.msgIds || null,
      attachments: payloadData.attachments || [], // [{ type, hash, name, dataBase64 }]
      sentAt: sentAt,
      isSelfCopy: false
    };


    // Шифруем конверт публичным ключом получателя
    var recipientEnvelope = await Crypto.sealEnvelope(
      messageForRecipient,
      recipientContact,
      myProfile
    );

    var tasks = [
      {
        targetHub: recipientContact.hub,
        filename: generateEnvelopeFilename(),
        envelope: recipientEnvelope
      }
    ];

    // Дубликат для себя (self-copy), чтобы другие наши устройства увидели исходящее сообщение
    // Не дублируем, если пишем в "Избранное" самому себе
    if (recipientContact.addr !== myProfile.addr && myProfile.myHub) {
      var messageSelfCopy = Object.assign({}, messageForRecipient, { isSelfCopy: true });
      var myAsRecipient = {
        addr: myProfile.addr,
        encPubKey: myProfile.encPubKey
      };
      var selfEnvelope = await Crypto.sealEnvelope(
        messageSelfCopy,
        myAsRecipient,
        myProfile
      );
      var selfHub = Object.assign({}, myProfile.myHub, { inboxPath: 'inbox/self' });
      tasks.push({
        targetHub: selfHub,
        filename: generateEnvelopeFilename(),
        envelope: selfEnvelope
      });
    }

    return {
      localMessage: Object.assign({}, messageForRecipient, { chatId: recipientContact.addr }),
      uploadTasks: tasks
    };
  }

  window.JotChat.Protocol = {
    createProfile: createProfile,
    buildContactCard: buildContactCard,
    parseContactCard: parseContactCard,
    exportSecretIdentity: exportSecretIdentity,
    importSecretIdentity: importSecretIdentity,
    prepareOutgoingPackets: prepareOutgoingPackets
  };
})();

