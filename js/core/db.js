// js/core/db.js — Локальное хранилище IndexedDB для JotChat PWA

(function() {
  window.JotChat = window.JotChat || {};

  var DB_NAME = 'JotChatLocalDB';
  var DB_VERSION = 1;
  var db = null;

  function initDB() {
    return new Promise(function(resolve) {
      try {
        var req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function(e) {
          var d = e.target.result;
          // Профиль текущего пользователя (ключ 'me')
          if (!d.objectStoreNames.contains('profile')) {
            d.createObjectStore('profile', { keyPath: 'id' });
          }
          // Контакты и их визитки (keyPath: 'addr')
          if (!d.objectStoreNames.contains('contacts')) {
            d.createObjectStore('contacts', { keyPath: 'addr' });
          }
          // Список диалогов (keyPath: 'chatId')
          if (!d.objectStoreNames.contains('chats')) {
            d.createObjectStore('chats', { keyPath: 'chatId' });
          }
          // История сообщений (keyPath: 'id', индекс по 'chatId')
          if (!d.objectStoreNames.contains('messages')) {
            var msgStore = d.createObjectStore('messages', { keyPath: 'id' });
            msgStore.createIndex('by_chat', 'chatId', { unique: false });
          }
          // Вложения (сжатые WebP-фото, аудио, документы)
          if (!d.objectStoreNames.contains('media')) {
            d.createObjectStore('media', { keyPath: 'hash' });
          }
          // Журнал уже скачанных файлов из облака (защита от повторного скачивания)
          if (!d.objectStoreNames.contains('processed')) {
            d.createObjectStore('processed', { keyPath: 'fileId' });
          }
        };
        req.onsuccess = function(e) { db = e.target.result; resolve(db); };
        req.onerror = function() { resolve(null); };
      } catch (e) { resolve(null); }
    });
  }

  function dbOp(storeName, mode, callback) {
    return new Promise(function(resolve) {
      if (!db) return resolve(null);
      try {
        var tx = db.transaction(storeName, mode);
        var req = callback(tx.objectStore(storeName));
        req.onsuccess = function() { resolve(req.result); };
        req.onerror = function() { resolve(null); };
      } catch (e) { resolve(null); }
    });
  }

  // --- Профиль ---
  function getProfile() {
    return dbOp('profile', 'readonly', function(s) { return s.get('me'); });
  }
  function saveProfile(profileObj) {
    profileObj.id = 'me';
    return dbOp('profile', 'readwrite', function(s) { return s.put(profileObj); });
  }

  // --- Контакты ---
  function getAllContacts() {
    return dbOp('contacts', 'readonly', function(s) { return s.getAll(); }).then(function(r) { return r || []; });
  }

    async function saveContact(contact) {
    var existingList = await getAllContacts();
    // Ищем, нет ли уже этого человека по его неизменному публичному ключу encPubKey или signPubKey
    var samePerson = existingList.find(function(c) {
      return (c.encPubKey && contact.encPubKey && c.encPubKey === contact.encPubKey) ||
             (c.signPubKey && contact.signPubKey && c.signPubKey === contact.signPubKey);
    });

    if (samePerson) {
      // Объединяем все облачные хабы собеседника без дублей
      var oldHubs = (Array.isArray(samePerson.hubs) && samePerson.hubs.length > 0)
        ? samePerson.hubs
        : [samePerson.hub];
      var newHubs = (Array.isArray(contact.hubs) && contact.hubs.length > 0)
        ? contact.hubs
        : [contact.hub];
      var mergedHubs = oldHubs.slice();

      newHubs.forEach(function(nh) {
        if (!nh || !nh.provider) return;
        var exists = mergedHubs.some(function(oh) {
          return oh.provider === nh.provider && oh.inboxPath === nh.inboxPath;
        });
        if (!exists) mergedHubs.push(nh);
      });

      // Оставляем ПЕРВЫЙ запомненный адрес (samePerson.addr) и имя, чтобы переписка не раздваивалась
      samePerson.hub = newHubs[0] || samePerson.hub;
      samePerson.hubs = mergedHubs;
      if (contact.signPubKey && !samePerson.signPubKey) {
        samePerson.signPubKey = contact.signPubKey;
      }
      if (contact.encPubKey && !samePerson.encPubKey) {
        samePerson.encPubKey = contact.encPubKey;
      }
      if (typeof contact.avatarUrl === 'string') {
        samePerson.avatarUrl = contact.avatarUrl;
      }
      return dbOp('contacts', 'readwrite', function(s) { return s.put(samePerson); });

  }


  // --- Чаты и сообщения ---
  function getAllChats() {
    return dbOp('chats', 'readonly', function(s) { return s.getAll(); }).then(function(r) {
      return (r || []).sort(function(a, b) { return (b.lastAt || 0) - (a.lastAt || 0); });
    });
  }
  function saveChat(chat) {
    return dbOp('chats', 'readwrite', function(s) { return s.put(chat); });
  }
  function getMessagesByChat(chatId) {
    return new Promise(function(resolve) {
      if (!db) return resolve([]);
      var tx = db.transaction('messages', 'readonly');
      var idx = tx.objectStore('messages').index('by_chat');
      var req = idx.getAll(chatId);
      req.onsuccess = function() {
        var list = req.result || [];
        list.sort(function(a, b) { return (a.sentAt || 0) - (b.sentAt || 0); });
        resolve(list);
      };
      req.onerror = function() { resolve([]); };
    });
  }
  function getMessageById(msgId) {
    return dbOp('messages', 'readonly', function(s) { return s.get(msgId); });
  }
  function saveMessage(msg) {
    return dbOp('messages', 'readwrite', function(s) { return s.put(msg); });
  }
 
  function deleteMessage(msgId) {
    return dbOp('messages', 'readwrite', function(s) { return s.delete(msgId); });
  }

  async function deleteChatAndHistory(chatId) {
    var msgs = await getMessagesByChat(chatId);
    for (var i = 0; i < msgs.length; i++) {
      await deleteMessage(msgs[i].id);
    }
    await dbOp('chats', 'readwrite', function(s) { return s.delete(chatId); });
    await dbOp('contacts', 'readwrite', function(s) { return s.delete(chatId); });
  }

  

  

  // --- Медиа ---
  function getMedia(hash) {
    return dbOp('media', 'readonly', function(s) { return s.get(hash); });
  }
  function saveMedia(mediaObj) {
    return dbOp('media', 'readwrite', function(s) { return s.put(mediaObj); });
  }

  // --- Дедупликация входящих конвертов ---
  function isEnvelopeProcessed(fileId) {
    return dbOp('processed', 'readonly', function(s) { return s.get(fileId); }).then(function(r) { return !!r; });
  }
  function markEnvelopeProcessed(fileId) {
    return dbOp('processed', 'readwrite', function(s) {
      return s.put({ fileId: fileId, processedAt: Date.now() });
    });
  }

  window.JotChat.DB = {
    initDB: initDB,
    getProfile: getProfile,
    saveProfile: saveProfile,
    getAllContacts: getAllContacts,
    saveContact: saveContact,
    getAllChats: getAllChats,
    saveChat: saveChat,
    getMessagesByChat: getMessagesByChat,
    getMessageById: getMessageById,
    saveMessage: saveMessage,
    deleteMessage: deleteMessage,
    deleteChatAndHistory: deleteChatAndHistory,
    getMedia: getMedia,
    saveMedia: saveMedia,
    isEnvelopeProcessed: isEnvelopeProcessed,
    markEnvelopeProcessed: markEnvelopeProcessed
  };
})();



