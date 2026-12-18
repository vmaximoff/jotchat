// js/transport/sync-manager.js — Оркестратор Multi-Hub доставки, опроса (4 потока), квитанций и очистки TTL 7 дней

(function() {
  window.JotChat = window.JotChat || {};

  var TTL_MS = 7 * 24 * 60 * 60 * 1000;          // 7 дней хранения в транзитном буфере
  var CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;  // Проверка просроченных файлов раз в 6 часов
  var ACTIVE_POLL_MS = 5000;                     // 5 сек при активной вкладке
  var BACKGROUND_POLL_MS = 30000;                // 30 сек в фоне

  var pollTimer = null;
  var isPolling = false;
  var activeChatId = null;
  var onUpdateCallback = null;

  // Пул параллельного выполнения задач (4 потока)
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

  // 1. Отправка сообщения (во все хабы получателя + self-copy во все свои хабы)
  async function sendMessage(recipientAddr, payloadData) {
    var DB = window.JotChat.DB;
    var Protocol = window.JotChat.Protocol;

    var myProfile = await DB.getProfile();
    if (!myProfile) throw new Error('Профиль не настроен');

    var contacts = await DB.getAllContacts();
    var recipient = null;

    if (recipientAddr === myProfile.addr) {
      var myAllHubs = [myProfile.myHub].concat(myProfile.extraHubs || []).filter(Boolean).map(function(h) {
        return Object.assign({}, h, { inboxPath: 'inbox/self' });
      });
      recipient = Object.assign({}, myProfile, {
        hub: myAllHubs[0],
        hubs: myAllHubs
      });
    } else {
      recipient = contacts.find(function(c) { return c.addr === recipientAddr; });
    }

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

    // Параллельно отправляем конверты во все хабы получателя и свои хабы
    try {
      var recipientDeliveries = 0;
      var lastErr = null;

      await Promise.all(prepared.uploadTasks.map(async function(task) {
        try {
          var driver = getDriver(task.targetHub.provider);
          await driver.uploadEnvelope(task.targetHub, task.filename, task.envelope);
          if (!task.isSelfTask) recipientDeliveries++;
        } catch (e) {
          lastErr = e;
          console.warn('Ошибка доставки в хаб ' + task.targetHub.provider + ':', e);
        }
      }));

      if (recipientDeliveries === 0) {
        throw lastErr || new Error('Ни один из облачных хабов получателя недоступен');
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


// редактирование сообщения
  // Редактирование отправленного сообщения (в течение 15 минут)
  async function editMessage(recipientAddr, targetMsgId, newText) {
    var DB = window.JotChat.DB;
    var Protocol = window.JotChat.Protocol;

    var myProfile = await DB.getProfile();
    if (!myProfile) throw new Error('Профиль не настроен');

    var existingMsg = await DB.getMessageById(targetMsgId);
    if (!existingMsg) throw new Error('Сообщение не найдено');

    var editedAt = Date.now();
    existingMsg.text = newText;
    existingMsg.editedAt = editedAt;
    await DB.saveMessage(existingMsg);

    // Если это последнее сообщение в диалоге — обновляем превью в левой панели
    var chats = await DB.getAllChats();
    var chat = chats.find(function(c) { return c.chatId === recipientAddr; });
    if (chat && chat.lastAt === existingMsg.sentAt) {
      chat.lastMessage = newText;
      await DB.saveChat(chat);
    }

    if (onUpdateCallback) onUpdateCallback('message_edited', recipientAddr);

    // Определяем получателя (собеседник или «Избранное»)
    var recipient = null;
    if (recipientAddr === myProfile.addr) {
      var myAllHubs = [myProfile.myHub].concat(myProfile.extraHubs || []).filter(Boolean).map(function(h) {
        return Object.assign({}, h, { inboxPath: 'inbox/self' });
      });
      recipient = Object.assign({}, myProfile, { hub: myAllHubs[0], hubs: myAllHubs });
    } else {
      var contacts = await DB.getAllContacts();
      recipient = contacts.find(function(c) { return c.addr === recipientAddr; });
    }
    if (!recipient) return;

    var prepared = await Protocol.prepareOutgoingPackets(myProfile, recipient, {
      type: 'edit_message',
      targetMsgId: targetMsgId,
      text: newText,
      editedAt: editedAt
    });

    await Promise.all(prepared.uploadTasks.map(function(task) {
      var driver = getDriver(task.targetHub.provider);
      return driver.uploadEnvelope(task.targetHub, task.filename, task.envelope).catch(function() {});
    }));
  }

  async function toggleReaction(recipientAddr, targetMsgId, emoji) {
    var DB = window.JotChat.DB;
    var Protocol = window.JotChat.Protocol;
    var myProfile = await DB.getProfile();
    if (!myProfile) return;

    var msg = await DB.getMessageById(targetMsgId);
    if (!msg) return;

    msg.reactions = msg.reactions || {};
    var prevEmoji = msg.reactions[myProfile.addr];
    // Повторное нажатие на ту же реакцию снимает её
    var nextEmoji = (prevEmoji === emoji) ? '' : emoji;

    if (nextEmoji) {
      msg.reactions[myProfile.addr] = nextEmoji;
    } else {
      delete msg.reactions[myProfile.addr];
    }
    await DB.saveMessage(msg);
    if (onUpdateCallback) onUpdateCallback('reaction_updated', msg.chatId);

    var recipient = null;
    if (recipientAddr === myProfile.addr) {
      var myAllHubs = [myProfile.myHub].concat(myProfile.extraHubs || []).filter(Boolean).map(function(h) {
        return Object.assign({}, h, { inboxPath: 'inbox/self' });
      });
      recipient = Object.assign({}, myProfile, { hub: myAllHubs[0], hubs: myAllHubs });
    } else {
      var contacts = await DB.getAllContacts();
      recipient = contacts.find(function(c) { return c.addr === recipientAddr; });
    }
    if (!recipient) return;

    var prepared = await Protocol.prepareOutgoingPackets(myProfile, recipient, {
      type: 'reaction',
      targetMsgId: targetMsgId,
      emoji: nextEmoji
    });

    await Promise.all(prepared.uploadTasks.map(function(task) {
      var driver = getDriver(task.targetHub.provider);
      return driver.uploadEnvelope(task.targetHub, task.filename, task.envelope).catch(function() {});
    }));
  }

  

  // Отправка служебного подтверждения о прочтении (без создания пузыря в чате)
  async function sendReadReceipt(recipientAddr, msgIds) {
    if (!recipientAddr || !Array.isArray(msgIds) || msgIds.length === 0) return false;
    var DB = window.JotChat.DB;
    var Protocol = window.JotChat.Protocol;

    var myProfile = await DB.getProfile();
    if (!myProfile || recipientAddr === myProfile.addr) return false;

    var contacts = await DB.getAllContacts();
    var recipient = contacts.find(function(c) { return c.addr === recipientAddr; });
    if (!recipient) return false;

    try {
      var prepared = await Protocol.prepareOutgoingPackets(myProfile, recipient, {
        type: 'read_receipt',
        msgIds: msgIds
      });

      var sentCount = 0;
      await Promise.all(prepared.uploadTasks.map(async function(task) {
        try {
          var driver = getDriver(task.targetHub.provider);
          await driver.uploadEnvelope(task.targetHub, task.filename, task.envelope);
          if (!task.isSelfTask) sentCount++;
        } catch (e) {}
      }));

      return sentCount > 0;
    } catch (e) {
      console.warn('Ошибка отправки квитанции прочтения:', e);
      return false;
    }
  }

  // 2. Обновление карточки диалога в списке чатов
   async function updateChatSummary(chatId, fallbackName, msg, incrementUnread) {
    var DB = window.JotChat.DB;
    var myProfile = await DB.getProfile();
    var isSaved = (myProfile && chatId === myProfile.addr);

    var chats = await DB.getAllChats();
    var existing = chats.find(function(c) { return c.chatId === chatId; }) || {
      chatId: chatId,
      title: isSaved ? 'Избранное' : (fallbackName || chatId.split('@')[0]),
      unreadCount: 0
    };

    if (isSaved) {
      existing.title = 'Избранное';
    }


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

  // 3. Опрос входящих конвертов по ВСЕМ подключённым хабам (Polling в 4 потока)
  async function pollInbox() {
    if (isPolling) return;
    isPolling = true;

    try {
      var DB = window.JotChat.DB;
      var Crypto = window.JotChat.Crypto;

      var myProfile = await DB.getProfile();
      if (!myProfile) return;

      var myHubs = [myProfile.myHub].concat(myProfile.extraHubs || []).filter(function(h) {
        return h && h.provider;
      });
      if (myHubs.length === 0) return;

      var contactsList = await DB.getAllContacts();
      var contactsMap = {};
      contactsList.forEach(function(c) { contactsMap[c.addr] = c; });

      var receivedAny = false;
      var receivedIncoming = false;
      var now = Date.now();
      var lastCleanup = Number(localStorage.getItem('jotchat_last_ttl_cleanup') || '0');
      var shouldCleanupNow = (now - lastCleanup > CLEANUP_INTERVAL_MS);
      var didAnyCleanup = false;

      // Опрашиваем каждый подключённый хаб (основной + резервные)
      for (var hIdx = 0; hIdx < myHubs.length; hIdx++) {
        var currentHub = myHubs[hIdx];
        var hubPrefix = currentHub.provider + '_' + hIdx + ':';

        try {
          var driver = getDriver(currentHub.provider);
          var listing = await driver.listInbox(currentHub);

          if (listing.notModified || !Array.isArray(listing.files)) continue;

          var newFiles = [];
          var expiredFiles = [];

          for (var i = 0; i < listing.files.length; i++) {
            var f = listing.files[i];
            if (f.createdAt && (now - f.createdAt > TTL_MS)) {
              expiredFiles.push(f);
            }
            var processedKey = hubPrefix + f.fileId;
            var alreadyDone = await DB.isEnvelopeProcessed(processedKey);
            if (!alreadyDone) {
              newFiles.push(f);
            }
          }

          if (newFiles.length > 0) {
            await runParallelPool(newFiles, 4, async function(fileInfo) {
              try {
                var envelope = await driver.downloadEnvelope(currentHub, fileInfo);
                if (!envelope) return;

                var unsealed = await Crypto.unsealEnvelope(envelope, myProfile, contactsMap);
                await DB.markEnvelopeProcessed(hubPrefix + fileInfo.fileId);

                if (!unsealed || !unsealed.message) return;

                var msg = unsealed.message;

         


                            
                      // Обработка служебной квитанции о прочтении (двойная галочка)
                if (msg.type === 'read_receipt' && Array.isArray(msg.msgIds)) {
                  if (!msg.isSelfCopy) {
                    var updatedChatId = null;
                    for (var r = 0; r < msg.msgIds.length; r++) {
                      var targetMsg = await DB.getMessageById(msg.msgIds[r]);
                      if (targetMsg && targetMsg.status !== 'read') {
                        targetMsg.status = 'read';
                        await DB.saveMessage(targetMsg);
                        updatedChatId = targetMsg.chatId;
                      }
                    }
                    if (updatedChatId && onUpdateCallback) {
                      onUpdateCallback('messages_read', updatedChatId);
                    }
                  } else {
                    var targetSyncContact = contactsList.find(function(c) { return c.addr === msg.to; });
                    var syncDialogId = targetSyncContact ? targetSyncContact.addr : msg.to;

                    var allChats = await DB.getAllChats();
                    var targetChat = allChats.find(function(c) { return c.chatId === syncDialogId; });
                    if (targetChat && targetChat.unreadCount > 0) {
                      targetChat.unreadCount = 0;
                      await DB.saveChat(targetChat);
                      if (onUpdateCallback) onUpdateCallback('unread_cleared', syncDialogId);
                    }
                  }
                  return;
                }



                          // Обработка обновления аватара собеседника (или своего с другого устройства)
                if (msg.type === 'avatar_update') {
                  var senderNick = (msg.from || '').split('@')[0];
                  var isMyOwn = (msg.from === myProfile.addr) ||
                                (unsealed.senderSignPub && unsealed.senderSignPub === myProfile.signPubKey);

                  if (isMyOwn) {
                    myProfile.avatarUrl = msg.text || '';
                    await DB.saveProfile(myProfile);
                    if (onUpdateCallback) onUpdateCallback('avatar_updated', myProfile.addr);
                  } else {
                    var peerCnt = contactsList.find(function(c) {
                      return c.addr === msg.from ||
                             (unsealed.senderSignPub && c.signPubKey === unsealed.senderSignPub) ||
                             (senderNick && c.addr.split('@')[0] === senderNick);
                    });
                    if (peerCnt) {
                      peerCnt.avatarUrl = msg.text || '';
                      if (unsealed.senderSignPub && !peerCnt.signPubKey) {
                        peerCnt.signPubKey = unsealed.senderSignPub;
                      }
                      await DB.saveContact(peerCnt);
                      if (onUpdateCallback) onUpdateCallback('avatar_updated', peerCnt.addr);
                    }
                  }
                  return;
                }

                // Обработка редактирования сообщения собеседником (или с другого своего устройства)
                if (msg.type === 'edit_message' && msg.targetMsgId) {
                  var origMsg = await DB.getMessageById(msg.targetMsgId);
                  if (origMsg) {
                    var senderNick = (msg.from || '').split('@')[0];
                    var isEditorMe = (msg.from === myProfile.addr) ||
                                     (unsealed.senderSignPub && unsealed.senderSignPub === myProfile.signPubKey);

                    // Проверяем, что редактор — действительно автор исходного сообщения (и укладывается в окно ~16 мин с учётом расхождения часов)
                    var isSameAuthor = isEditorMe
                      ? (origMsg.from === myProfile.addr || origMsg.isSelfCopy)
                      : (!origMsg.isSelfCopy && origMsg.from !== myProfile.addr &&
                         (origMsg.from === msg.from || origMsg.from.split('@')[0] === senderNick));

                    var withinWindow = !origMsg.sentAt || ((msg.editedAt || Date.now()) - origMsg.sentAt <= 16 * 60 * 1000);

                    if (isSameAuthor && withinWindow) {
                      origMsg.text = msg.text || '';
                      origMsg.editedAt = msg.editedAt || Date.now();
                      await DB.saveMessage(origMsg);

                      var allChatsForEdit = await DB.getAllChats();
                      var targetChatEdit = allChatsForEdit.find(function(c) { return c.chatId === origMsg.chatId; });
                      if (targetChatEdit && targetChatEdit.lastAt === origMsg.sentAt) {
                        targetChatEdit.lastMessage = origMsg.text;
                        await DB.saveChat(targetChatEdit);
                      }

                      if (onUpdateCallback) onUpdateCallback('message_edited', origMsg.chatId);
                    }
                  }
                  return;
                }

                // Обработка быстрой эмодзи-реакции
                if (msg.type === 'reaction' && msg.targetMsgId) {
                  var reactTargetMsg = await DB.getMessageById(msg.targetMsgId);
                  if (reactTargetMsg) {
                    reactTargetMsg.reactions = reactTargetMsg.reactions || {};
                    if (msg.emoji) {
                      reactTargetMsg.reactions[msg.from] = msg.emoji;
                    } else {
                      delete reactTargetMsg.reactions[msg.from];
                    }
                    await DB.saveMessage(reactTargetMsg);
                    if (onUpdateCallback) onUpdateCallback('reaction_updated', reactTargetMsg.chatId);
                  }
                  return;
                }

                
                
// Дедупликация Multi-Hub: если это сообщение уже пришло из другого облака — пропускаем
if (msg.id && await DB.getMessageById(msg.id)) {
return;
}
                var msg = unsealed.message;
                var dialogId = msg.isSelfCopy ? msg.to : msg.from;

                // 1. Проверяем, не наше ли это собственное сообщение (с другого нашего облака или устройства)
                var isFromMe = (msg.from === myProfile.addr) ||
                               (unsealed.senderSignPub && unsealed.senderSignPub === myProfile.signPubKey);

                if (isFromMe) {
                  if (msg.isSelfCopy && msg.to !== myProfile.addr) {
                    var targetCnt = contactsList.find(function(c) { return c.addr === msg.to; });
                    dialogId = targetCnt ? targetCnt.addr : msg.to;
                  } else {
                    dialogId = myProfile.addr; // Всегда направляем в единое "Избранное"
                  }
                } else {
                  // 2. Ищем отправителя в контактах по адресу ИЛИ по публичному ключу подписи (даже если он сменил облако или ник)
                  var matchedContact = contactsList.find(function(c) {
                    return c.addr === msg.from ||
                           (unsealed.senderSignPub && c.signPubKey === unsealed.senderSignPub);
                  });

                  if (matchedContact) {
                    dialogId = matchedContact.addr; // Направляем в первую запомненную ветку!
                  } else {
                    // 3. Если отправителя ещё нет в локальных контактах — подтягиваем из users/ текущего хаба
                    var senderNick = msg.from.split('@')[0];
                    if (driver.checkUserRecord) {
                      var hubUser = await driver.checkUserRecord(currentHub, senderNick).catch(function() { return null; });
                      if (hubUser && hubUser.encPubKey) {
                        // Проверяем ещё раз по encPubKey из реестра хаба (вдруг в локальном контакте не было signPubKey)
                        var matchedByEnc = contactsList.find(function(c) {
                          return c.encPubKey === hubUser.encPubKey;
                        });

                        if (matchedByEnc) {
                          dialogId = matchedByEnc.addr;
                        } else {
                          var autoContactHub = Object.assign({}, currentHub, {
                            inboxPath: 'inbox/ch_' + senderNick
                          });
                          var autoContact = {
                            addr: hubUser.addr || msg.from,
                            name: hubUser.name || msg.fromName || senderNick,
                            encPubKey: hubUser.encPubKey,
                            signPubKey: hubUser.signPubKey || unsealed.senderSignPub || null,
                            hub: autoContactHub,
                            hubs: [autoContactHub],
                            addedAt: Date.now()
                          };
                          await DB.saveContact(autoContact);
                          contactsList.push(autoContact);
                          contactsMap[autoContact.addr] = autoContact;
                          dialogId = autoContact.addr;
                        }
                      }
                    }
                  }
                }

                msg.chatId = dialogId;
                msg.verified = unsealed.verified;
                msg.status = 'received';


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
}
if (expiredFiles.length > 0 && shouldCleanupNow) {
await driver.deleteEnvelopes(currentHub, expiredFiles);
didAnyCleanup = true;
}
} catch (hubErr) {
console.warn('Ошибка опроса хаба ' + currentHub.provider + ':', hubErr);
}
}
if (receivedAny && onUpdateCallback) {
onUpdateCallback('inbox_updated', { hasNewIncoming: receivedIncoming });
}
if (activeChatId && !document.hidden) {
await markChatMessagesAsRead(activeChatId);
}
if (didAnyCleanup) {
localStorage.setItem('jotchat_last_ttl_cleanup', String(now));
}
} catch (err) {
console.warn('Общая ошибка опроса inbox:', err);
} finally {
isPolling = false;
}
}
// 4. Запуск фонового цикла опроса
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


  async function markChatMessagesAsRead(chatId) {
    if (!chatId) return;
    var DB = window.JotChat.DB;
    var myProfile = await DB.getProfile();
    if (!myProfile || chatId === myProfile.addr) return;

    var msgs = await DB.getMessagesByChat(chatId);
    var toAckMsgs = [];

    for (var i = 0; i < msgs.length; i++) {
      var m = msgs[i];
      // Считаем входящим любое сообщение в этом диалоге, которое пришло не от нас самих
        var myNick = myProfile.addr.split('@')[0];
      var isIncoming = (m.from !== myProfile.addr && m.from.split('@')[0] !== myNick && !m.isSelfCopy);

      if (isIncoming && !m.readAckSent) {
        toAckMsgs.push(m);
      }
    }

    if (toAckMsgs.length === 0) return;

    var toAckIds = toAckMsgs.map(function(m) { return m.id; });
    // Отправляем квитанцию по chatId (основному адресу объединённого контакта)
    var sentOk = await sendReadReceipt(chatId, toAckIds);

    if (sentOk) {
      for (var j = 0; j < toAckMsgs.length; j++) {
        toAckMsgs[j].readAckSent = true;
        await DB.saveMessage(toAckMsgs[j]);
      }
    }
  }


  async function broadcastAvatarUpdate(avatarDataUrl) {
    var DB = window.JotChat.DB;
    var Protocol = window.JotChat.Protocol;
    var myProfile = await DB.getProfile();
    if (!myProfile) return;

    var contacts = await DB.getAllContacts();
    var mySelfTarget = {
      addr: myProfile.addr,
      name: myProfile.name,
      encPubKey: myProfile.encPubKey,
      hub: Object.assign({}, myProfile.myHub, { inboxPath: 'inbox/self' }),
      hubs: [myProfile.myHub].concat(myProfile.extraHubs || []).filter(Boolean).map(function(h) {
        return Object.assign({}, h, { inboxPath: 'inbox/self' });
      })
    };

    var targets = contacts.concat([mySelfTarget]);
    for (var i = 0; i < targets.length; i++) {
      try {
        var prepared = await Protocol.prepareOutgoingPackets(myProfile, targets[i], {
          type: 'avatar_update',
          text: avatarDataUrl || ''
        });
        await Promise.all(prepared.uploadTasks.map(function(task) {
          var driver = getDriver(task.targetHub.provider);
          return driver.uploadEnvelope(task.targetHub, task.filename, task.envelope).catch(function() {});
        }));
      } catch (e) {}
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
    editMessage: editMessage,
    toggleReaction: toggleReaction,
    broadcastAvatarUpdate: broadcastAvatarUpdate,
    pollInbox: pollInbox,
    startPolling: startPolling,
    stopPolling: stopPolling,
    setActiveChat: setActiveChat
  };

})();


