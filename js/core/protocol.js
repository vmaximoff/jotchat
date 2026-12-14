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

  // 2. Генерация публичной визитки контакта (JOTCHAT_CARD:...) с изолированной подпапкой
  function buildContactCard(profile, customChannelPath) {
    var baseHub = Object.assign({}, profile.publicHub || profile.myHub);
    baseHub.inboxPath = customChannelPath || generateChannelPath();

    var cardObj = {
      v: 1,
      addr: profile.addr,
      name: profile.name,
      encPubKey: profile.encPubKey,
      signPubKey: profile.signPubKey,
      hub: baseHub
    };
    return CARD_PREFIX + utf8ToB64(JSON.stringify(cardObj));
  }

  // 3. Парсинг входящей визитки (из QR-сканера или буфера обмена)
  function parseContactCard(rawString) {
    var clean = (rawString || '').trim();
    if (clean.indexOf(CARD_PREFIX) !== 0) {
      throw new Error('Неверный формат визитки (ожидается JOTCHAT_CARD:...)');
    }
    var jsonStr = b64ToUtf8(clean.slice(CARD_PREFIX.length));
    var card = JSON.parse(jsonStr);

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

  // 4. Экспорт/импорт приватных ключей профиля для переноса на второе устройство (телефон <-> ПК)
  function exportSecretIdentity(profile) {
    return TRANSFER_PREFIX + utf8ToB64(JSON.stringify(profile));
  }

  async function importSecretIdentity(rawString) {
    var clean = (rawString || '').trim();
    if (clean.indexOf(TRANSFER_PREFIX) !== 0) {
      throw new Error('Неверный формат секретного ключа профиля');
    }
    var profile = JSON.parse(b64ToUtf8(clean.slice(TRANSFER_PREFIX.length)));
    if (!profile.encPrivJwk || !profile.signPrivJwk || !profile.addr) {
      throw new Error('Секретный ключ повреждён');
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

