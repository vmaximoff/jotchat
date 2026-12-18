// js/core/protocol.js — Протокол визиток (v3 Multi-Hub), сообщений и конвертов JotChat
(function() {
  window.JotChat = window.JotChat || {};

  var CARD_PREFIX = 'JOTCHAT_CARD:';
  var TRANSFER_PREFIX = 'JOTCHAT_SECRET:';
  var P256_SPKI_PREFIX = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE';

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

  function stripSpkiPrefix(b64) {
    return (b64 && b64.indexOf(P256_SPKI_PREFIX) === 0)
      ? b64.slice(P256_SPKI_PREFIX.length)
      : b64;
  }

  function restoreSpkiPrefix(shortB64) {
    if (!shortB64) return null;
    return shortB64.length === 88 ? (P256_SPKI_PREFIX + shortB64) : shortB64;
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

  // Упаковка одного хаба в компактный массив для QR-визитки
  function encodeHubToArray(srcHub, channel) {
    var arr = [srcHub.provider, channel];
    if (srcHub.provider === 'dropbox') {
      if (srcHub.accessToken && !srcHub.refreshToken) {
        arr.push('w', srcHub.accessToken); // Write-Only токен
      } else {
        arr.push('r', srcHub.appKey, srcHub.refreshToken); // PKCE Refresh
      }
    } else if (srcHub.provider === 'yandex') {
      arr.push(srcHub.token, srcHub.proxy || '');
    } else if (srcHub.provider === 'github') {
      arr.push(srcHub.owner, srcHub.repo, srcHub.token);
    }
    return arr;
  }

  // Распаковка компактного массива хаба обратно в объект конфигурации
  function decodeArrayToHub(hArr) {
    if (!Array.isArray(hArr) || !hArr[0]) return null;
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
    return hubObj;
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
      myHub: hubConfig,        // Основной хаб (полные права)
      publicHub: hubConfig,    // Публичные реквизиты основного хаба для визитки
      extraHubs: [],           // Резервные входящие хабы (Multi-Hub)
      createdAt: Date.now()
    };

    await window.JotChat.DB.saveProfile(profile);
    return profile;
  }

  // 2. Генерация компактной публичной визитки (работает и для своего профиля, и для пересылки чужого контакта)
  function buildContactCard(profileOrContact, customChannelPath) {
    var encodedHubs = [];

    // Если передан чужой контакт с уже настроенными хабами — сохраняем их оригинальные пути
    if (Array.isArray(profileOrContact.hubs) && profileOrContact.hubs.length > 0 && !profileOrContact.myHub) {
      encodedHubs = profileOrContact.hubs.map(function(h) {
        return encodeHubToArray(h, customChannelPath || h.inboxPath || 'inbox');
      });
    } else {
      var channel = customChannelPath || generateChannelPath();
      var allMyHubs = [profileOrContact.publicHub || profileOrContact.myHub]
        .concat(profileOrContact.extraHubs || [])
        .filter(Boolean);
      encodedHubs = allMyHubs.map(function(h) {
        return encodeHubToArray(h, channel);
      });
    }

    var cardObj = {
      v: 3,
      a: profileOrContact.addr,
      n: profileOrContact.name,
      e: stripSpkiPrefix(profileOrContact.encPubKey),
      s: stripSpkiPrefix(profileOrContact.signPubKey),
      hs: encodedHubs
    };
    return CARD_PREFIX + utf8ToB64(JSON.stringify(cardObj));
  }


  // 3. Парсинг входящей визитки (поддерживает v3 Multi-Hub, v2 и v1)
  function parseContactCard(rawString) {
    var clean = (rawString || '').trim();
    if (clean.indexOf(CARD_PREFIX) !== 0) {
      throw new Error('Неверный формат визитки (ожидается JOTCHAT_CARD:...)');
    }
    var jsonStr = b64ToUtf8(clean.slice(CARD_PREFIX.length));
    var card = JSON.parse(jsonStr);

    // Формат v3 (Multi-Hub)
    if (card.v === 3 && Array.isArray(card.hs)) {
      var hubsList = card.hs.map(decodeArrayToHub).filter(Boolean);
      if (!card.a || !card.e || hubsList.length === 0) {
        throw new Error('Визитка v3 повреждена');
      }
      return {
        addr: card.a,
        name: card.n || card.a.split('@')[0],
        encPubKey: restoreSpkiPrefix(card.e),
        signPubKey: restoreSpkiPrefix(card.s),
        hub: hubsList[0],
        hubs: hubsList,
        addedAt: Date.now()
      };
    }

    // Формат v2 (одиночный компактный хаб)
    if (card.v === 2 && Array.isArray(card.h)) {
      var singleHub = decodeArrayToHub(card.h);
      if (!card.a || !card.e || !singleHub) {
        throw new Error('Визитка v2 повреждена');
      }
      return {
        addr: card.a,
        name: card.n || card.a.split('@')[0],
        encPubKey: restoreSpkiPrefix(card.e),
        signPubKey: restoreSpkiPrefix(card.s),
        hub: singleHub,
        hubs: [singleHub],
        addedAt: Date.now()
      };
    }

    // Формат v1 (устаревший полный JSON)
    if (!card.addr || !card.encPubKey || !card.hub || !card.hub.provider) {
      throw new Error('Визитка повреждена или не содержит реквизитов облака');
    }
    return {
      addr: card.addr,
      name: card.name || card.addr.split('@')[0],
      encPubKey: card.encPubKey,
      signPubKey: card.signPubKey || null,
      hub: card.hub,
      hubs: [card.hub],
      addedAt: Date.now()
    };
  }

  // 4. Компактный экспорт/импорт приватных ключей профиля (включая резервные хабы)
  function exportSecretIdentity(profile) {
    var compact = {
      v: 2,
      a: profile.addr,
      n: profile.name,
      ep: profile.encPubKey,
      ed: profile.encPrivJwk.d,
      ex: profile.encPrivJwk.x,
      ey: profile.encPrivJwk.y,
      sp: profile.signPubKey,
      sd: profile.signPrivJwk.d,
      sx: profile.signPrivJwk.x,
      sy: profile.signPrivJwk.y,
      mh: profile.myHub,
      ph: profile.publicHub,
      eh: profile.extraHubs || []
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
        extraHubs: Array.isArray(obj.eh) ? obj.eh : [],
        createdAt: Date.now()
      };
    } else {
      if (!obj.encPrivJwk || !obj.signPrivJwk || !obj.addr) {
        throw new Error('Секретный ключ повреждён или вставлен не полностью');
      }
      obj.extraHubs = Array.isArray(obj.extraHubs) ? obj.extraHubs : [];
      profile = obj;
    }

    await window.JotChat.DB.saveProfile(profile);
    return profile;
  }

  // 5. Подготовка пакетов для отправки во ВСЕ хабы получателя + self-copy во все свои хабы
  async function prepareOutgoingPackets(myProfile, recipientContact, payloadData) {
    var Crypto = window.JotChat.Crypto;
    var msgId = 'msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    var sentAt = Date.now();

       var messageForRecipient = {
      id: msgId,
      from: myProfile.addr,
      fromName: myProfile.name,
      to: recipientContact.addr,
      type: payloadData.type || 'text',
      text: payloadData.text || '',
            replyTo: payloadData.replyTo || null,
      forwardedFrom: payloadData.forwardedFrom || null,
      targetMsgId: payloadData.targetMsgId || null,
         emoji: payloadData.emoji || null,
      editedAt: payloadData.editedAt || null,
      msgIds: payloadData.msgIds || null,
      attachments: payloadData.attachments || [],
      sentAt: sentAt,
      isSelfCopy: false
    };

    var recipientEnvelope = await Crypto.sealEnvelope(
      messageForRecipient,
      recipientContact,
      myProfile
    );

    var targetHubs = (Array.isArray(recipientContact.hubs) && recipientContact.hubs.length > 0)
      ? recipientContact.hubs
      : [recipientContact.hub];

    var tasks = targetHubs.map(function(h) {
      return {
        targetHub: h,
        filename: generateEnvelopeFilename(),
        envelope: recipientEnvelope,
        isSelfTask: false
      };
    });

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
var myAllHubs = [myProfile.myHub].concat(myProfile.extraHubs || []).filter(Boolean);
myAllHubs.forEach(function(mh) {
var selfHub = Object.assign({}, mh, { inboxPath: 'inbox/self' });
tasks.push({
targetHub: selfHub,
filename: generateEnvelopeFilename(),
envelope: selfEnvelope,
isSelfTask: true
});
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
