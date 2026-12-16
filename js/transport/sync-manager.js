// js/transport/sync-manager.js — Оркестратор доставки, опроса (4 потока) и очистки TTL 7 дней
(function() {
  window.JotChat = window.JotChat || {};

  var TTL_MS = 7 * 24 * 60 * 60 * 1000;          // 7 дней хранения в транзитном буфере
  var CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;  // Проверка просроченных файлов раз в 6 часов
  var ACTIVE_POLL_MS = 5000;                     // 5 сек при активной вкладке
  var BACKGROUND_POLL_MS = 30000;                // 30 сек в фоне

  var pollTimer = null;
  var isPolling = false;
  var activeChatId = null; // ID открытого сейчас диалога (чтобы не накручивать непрочитанные)
  var onUpdateCallback = null; // Колбэк для перерисовки UI

  // Пул параллельного выполнения задач (перенесён из notally-pwa)
  async function runParallelPool(items, concurrency, workerFn) {
    if (!items || items.length === 0) return;
    var idx = 0;
    var workers = [];
    for (var w = 0; w < Math.min(concurrency, items.length); w++) {
      workers.push((async function() {
        while (idx < items.length) {
          var current = items[idx++];
          await workerFn(current);
        }
      })());
    }
    await Promise.all(workers);
  }

  function getDriver(providerName) {
    var driver = window.JotChat.Drivers[providerName];
    if (!driver) throw new Error('Неизвестный облачный провайдер: ' + providerName);
    return driver;
  }

  // 1. Отправка сообщения (текст + вложения)
  async function sendMessage(recipientAddr, payloadData) {
    var DB = window.JotChat.DB;
    var Protocol = window.JotChat.Protocol;

    var myProfile = await DB.getProfile();
    if (!myProfile) throw new Error('Профиль не настроен');

    var contacts = await DB.getAllContacts();
    var recipient = (recipientAddr === myProfile.addr)
      ? Object.assign({}, myProfile, {
          hub: Object.assign({}, myProfile.myHub, { inboxPath: 'inbox/self' })
        })
      : contacts.find(function(c) { return c.addr === recipientAddr; });



    if (!recipient) throw new Error('Контакт не найден: ' + recipientAddr);

    // Сохраняем вложения в локальную таблицу media
    if (Array.isArray(payloadData.attachments)) {
      for (var i = 0; i < payloadData.attachments.length; i++) {
        var att = payloadData.attachments[i];
        if (att && att.hash && att.dataBase64) {
          await DB.saveMedia({
            hash: att.hash,
            mimeType: att.type || 'image/webp',
            name: att.name || 'file',
            dataUrl: 'data:' + (att.type || 'image/webp') + ';base64,' + att.dataBase64
          });
        }
      }
    }

    var prepared = await Protocol.prepareOutgoingPackets(myProfile, recipient, payloadData);
    var localMsg = prepared.localMessage;
    localMsg.status = 'sending';

    // Мгновенно пишем в локальную БД (Optimistic UI)
    await DB.saveMessage(localMsg);
    await updateChatSummary(recipient.addr, recipient.name, localMsg, false);
    if (onUpdateCallback) onUpdateCallback('message_sent', localMsg);

    // Отправляем конверты в облако получателя и self-copy в своё облако
    try {
      for (var t = 0; t < prepared.uploadTasks.length; t++) {
        var task = prepared.uploadTasks[t];
        var driver = getDriver(task.targetHub.provider);
        await driver.uploadEnvelope(task.targetHub, task.filename, task.envelope);
      }
      localMsg.status = 'sent';
      await DB.saveMessage(localMsg);
      if (onUpdateCallback) onUpdateCallback('message_delivered', localMsg);
    } catch (err) {
      localMsg.status = 'error';
      localMsg.errorText = err.message || String(err);
      await DB.saveMessage(localMsg);
      if (onUpdateCallback) onUpdateCallback('message_error', localMsg);
      throw err;
    }

    return localMsg;
  }


  // Отправка служебного подтверждения о прочтении (без создания пузыря в чате)
  async function sendReadReceipt(recipientAddr, msgIds) {
    if (!recipientAddr || !Array.isArray(msgIds) || msgIds.length === 0) return;
    var DB = window.JotChat.DB;
    var Protocol = window.JotChat.Protocol;

    var myProfile = await DB.getProfile();
    if (!myProfile || recipientAddr === myProfile.addr) return; // Для "Избранного" квитанции не нужны

    var contacts = await DB.getAllContacts();
    var recipient = contacts.find(function(c) { return c.addr === recipientAddr; });
    if (!recipient) return;

    try {
      var prepared = await Protocol.prepareOutgoingPackets(myProfile, recipient, {
        type: 'read_receipt',
        msgIds: msgIds
      });

      for (var t = 0; t < prepared.uploadTasks.length; t++) {
        var task = prepared.uploadTasks[t];
        var driver = getDriver(task.targetHub.provider);
        await driver.uploadEnvelope(task.targetHub, task.filename, task.envelope);
      }
      return true;
    } catch (e) {
      console.warn('Ошибка отправки квитанции прочтения:', e);
      return false;
    }

  }

  

  // 2. Обновление карточки диалога в списке чатов
  async function updateChatSummary(chatId, fallbackName, msg, incrementUnread) {
    var DB = window.JotChat.DB;
    var chats = await DB.getAllChats();
    var existing = chats.find(function(c) { return c.chatId === chatId; }) || {
      chatId: chatId,
      title: fallbackName || chatId.split('@')[0],
      unreadCount: 0
    };

    var previewText = msg.text
      ? msg.text
      : (msg.attachments && msg.attachments.length > 0 ? '📎 Вложение' : '');

    existing.lastMessage = previewText;
    existing.lastAt = msg.sentAt;
    existing.lastFromMe = (msg.isSelfCopy || msg.from !== chatId);

    if (incrementUnread && activeChatId !== chatId) {
      existing.unreadCount = (existing.unreadCount || 0) + 1;
    }
    await DB.saveChat(existing);
  }


  // 3. Опрос входящих конвертов (Polling в 4 потока)
  async function pollInbox() {
    if (isPolling) return;
    isPolling = true;

    try {
      var DB = window.JotChat.DB;
      var Crypto = window.JotChat.Crypto;

      var myProfile = await DB.getProfile();
      if (!myProfile || !myProfile.myHub || !myProfile.myHub.provider) return;

      var driver = getDriver(myProfile.myHub.provider);
      var listing = await driver.listInbox(myProfile.myHub);

      if (listing.notModified || !Array.isArray(listing.files)) return;

      var newFiles = [];
      var expiredFiles = [];
      var now = Date.now();

      for (var i = 0; i < listing.files.length; i++) {
        var f = listing.files[i];
        if (f.createdAt && (now - f.createdAt > TTL_MS)) {
          expiredFiles.push(f);
        }
        var alreadyDone = await DB.isEnvelopeProcessed(f.fileId);
        if (!alreadyDone) {
          newFiles.push(f);
        }
      }

      if (newFiles.length > 0) {
        var contactsList = await DB.getAllContacts();
        var contactsMap = {};
        contactsList.forEach(function(c) { contactsMap[c.addr] = c; });

        var receivedAny = false;
        var receivedIncoming = false;

        await runParallelPool(newFiles, 4, async function(fileInfo) {
          try {
            var envelope = await driver.downloadEnvelope(myProfile.myHub, fileInfo);
            if (!envelope) return;

            var unsealed = await Crypto.unsealEnvelope(envelope, myProfile, contactsMap);
            await DB.markEnvelopeProcessed(fileInfo.fileId);

            if (!unsealed || !unsealed.message) return;

                        var msg = unsealed.message;

            // Обработка служебной квитанции о прочтении
            if (msg.type === 'read_receipt' && Array.isArray(msg.msgIds)) {
              if (!msg.isSelfCopy) {
                // Собеседник прочитал наши сообщения — ставим им статус 'read' (двойная галочка)
                var chatMsgs = await DB.getMessagesByChat(msg.from);
                var updatedAny = false;
                for (var r = 0; r < chatMsgs.length; r++) {
                  if (msg.msgIds.indexOf(chatMsgs[r].id) !== -1 && chatMsgs[r].status !== 'read') {
                    chatMsgs[r].status = 'read';
                    await DB.saveMessage(chatMsgs[r]);
                    updatedAny = true;
                  }
                }
                if (updatedAny && onUpdateCallback) {
                  onUpdateCallback('messages_read', msg.from);
                }
              } else {
                // Другое наше устройство прочитало диалог с msg.to — сбрасываем счётчик непрочитанных
                var allChats = await DB.getAllChats();
                var targetChat = allChats.find(function(c) { return c.chatId === msg.to; });
                if (targetChat && targetChat.unreadCount > 0) {
                  targetChat.unreadCount = 0;
                  await DB.saveChat(targetChat);
                  if (onUpdateCallback) onUpdateCallback('unread_cleared', msg.to);
                }
              }
              return; // Служебный пакет обработан, пузырь в чат не добавляем
            }


            
            var dialogId = msg.isSelfCopy ? msg.to : msg.from;
            msg.chatId = dialogId;
            msg.verified = unsealed.verified;
            msg.status = 'received';

            if (!msg.isSelfCopy && msg.from !== myProfile.addr && !contactsMap[msg.from]) {
              var senderNick = msg.from.split('@')[0];
              if (driver.checkUserRecord) {
                var hubUser = await driver.checkUserRecord(myProfile.myHub, senderNick).catch(function() { return null; });
                if (hubUser && hubUser.encPubKey) {
                  var autoContact = {
                    addr: hubUser.addr || msg.from,
                    name: hubUser.name || msg.fromName || senderNick,
                    encPubKey: hubUser.encPubKey,
                    signPubKey: hubUser.signPubKey || unsealed.senderSignPub || null,
                    hub: Object.assign({}, myProfile.publicHub || myProfile.myHub, {
                      inboxPath: 'inbox/ch_' + senderNick
                    }),
                    addedAt: Date.now()
                  };
                  await DB.saveContact(autoContact);
                  contactsMap[msg.from] = autoContact;
                }
              }
            }

            if (Array.isArray(msg.attachments)) {
              for (var a = 0; a < msg.attachments.length; a++) {
                var att = msg.attachments[a];
                if (att && att.hash && att.dataBase64) {
                  await DB.saveMedia({
                    hash: att.hash,
                    mimeType: att.type || 'image/webp',
                    name: att.name || 'attachment',
                    dataUrl: 'data:' + (att.type || 'image/webp') + ';base64,' + att.dataBase64
                  });
                  delete att.dataBase64;
                }
              }
            }

            await DB.saveMessage(msg);
            await updateChatSummary(
              dialogId,
              msg.isSelfCopy ? null : msg.fromName,
              msg,
              !msg.isSelfCopy
            );
            receivedAny = true;
            if (!msg.isSelfCopy && msg.from !== myProfile.addr) {
              receivedIncoming = true;
            }
          } catch (e) {
            console.warn('Ошибка разбора конверта:', fileInfo.fileId, e);
          }
        });

            if (receivedAny && onUpdateCallback) {
          onUpdateCallback('inbox_updated', { hasNewIncoming: receivedIncoming });
        }
        // Если чат с собеседником сейчас открыт на экране — сразу отправляем ему квитанцию о прочтении
        if (activeChatId && !document.hidden) {
          await markChatMessagesAsRead(activeChatId);
        }
      }


      var lastCleanup = Number(localStorage.getItem('jotchat_last_ttl_cleanup') || '0');
      if (expiredFiles.length > 0 && (now - lastCleanup > CLEANUP_INTERVAL_MS)) {
        await driver.deleteEnvelopes(myProfile.myHub, expiredFiles);
        localStorage.setItem('jotchat_last_ttl_cleanup', String(now));
      }
    } catch (err) {
      console.warn('Ошибка опроса inbox:', err);
    } finally {
      isPolling = false;
    }
  }


  // 4. Запуск фонового цикла опроса с адаптацией под видимость вкладки
  function startPolling(updateCb) {
    if (updateCb) onUpdateCallback = updateCb;
    stopPolling();

    function scheduleNext() {
      var delay = document.hidden ? BACKGROUND_POLL_MS : ACTIVE_POLL_MS;
      pollTimer = setTimeout(async function() {
        await pollInbox();
        scheduleNext();
      }, delay);
    }

    // Первый опрос сразу при запуске
    pollInbox().then(scheduleNext);

    document.addEventListener('visibilitychange', function() {
      if (!document.hidden) {
        stopPolling();
        pollInbox().then(scheduleNext);
      }
    });
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  // Повторная отправка сообщения со статусом 'error'
  async function retryMessage(msgId) {
    var DB = window.JotChat.DB;
    if (!activeChatId) return;
    var msgs = await DB.getMessagesByChat(activeChatId);
    var failedMsg = msgs.find(function(m) { return m.id === msgId; });
    if (!failedMsg) return;

    var restoredAttachments = [];
    if (Array.isArray(failedMsg.attachments)) {
      for (var i = 0; i < failedMsg.attachments.length; i++) {
        var att = failedMsg.attachments[i];
        var mediaRec = att.hash ? await DB.getMedia(att.hash) : null;
        var b64 = att.dataBase64 || (mediaRec && mediaRec.dataUrl ? mediaRec.dataUrl.split(',')[1] : '');
        if (b64) {
          restoredAttachments.push({
            type: att.type || 'image/webp',
            hash: att.hash,
            name: att.name || 'file',
            dataBase64: b64
          });
        }
      }
    }

    await DB.deleteMessage(msgId);
    return await sendMessage(failedMsg.chatId, {
      type: failedMsg.type || 'text',
      text: failedMsg.text || '',
      replyTo: failedMsg.replyTo || null,
      attachments: restoredAttachments
    });
  }


  async function markChatMessagesAsRead(chatId) {
    if (!chatId) return;
    var DB = window.JotChat.DB;
    var myProfile = await DB.getProfile();
    if (!myProfile || chatId === myProfile.addr) return;

    var msgs = await DB.getMessagesByChat(chatId);
    var toAckMsgs = [];

    for (var i = 0; i < msgs.length; i++) {
      var m = msgs[i];
      var isIncoming = m.from === chatId && !m.isSelfCopy;
      if (isIncoming && !m.readAckSent) {
        toAckMsgs.push(m);
      }
    }

    if (toAckMsgs.length === 0) return;

    var toAckIds = toAckMsgs.map(function(m) { return m.id; });
    var sentOk = await sendReadReceipt(chatId, toAckIds);

    if (sentOk) {
      for (var j = 0; j < toAckMsgs.length; j++) {
        toAckMsgs[j].readAckSent = true;
        await DB.saveMessage(toAckMsgs[j]);
      }
    }
  }


  async function setActiveChat(chatId) {
    activeChatId = chatId;
    if (!chatId) return;
    var chats = await window.JotChat.DB.getAllChats();
    var current = chats.find(function(c) { return c.chatId === chatId; });
    if (current && current.unreadCount > 0) {
      current.unreadCount = 0;
      await window.JotChat.DB.saveChat(current);
      if (onUpdateCallback) onUpdateCallback('unread_cleared', chatId);
    }
    await markChatMessagesAsRead(chatId);
  }


  window.JotChat.Sync = {
    sendMessage: sendMessage,
    retryMessage: retryMessage,
    pollInbox: pollInbox,
    startPolling: startPolling,
    stopPolling: stopPolling,
    setActiveChat: setActiveChat
  };
})();

