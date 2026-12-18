// js/app.js — Главный контроллер интерфейса JotChat PWA
(function() {
  var currentChatId = null;
  var qrMediaStream = null;
  var activeReplyMsg = null;
  var activeEditMsg = null;
    var pendingAttachments = [];

  var EDIT_WINDOW_MS = 15 * 60 * 1000; // 15 минут на редактирование
  var contextTargetMsg = null;
  var pinnedCycleIndex = 0;

  function setStatus(text) {
    var el = document.getElementById('statusText');
    if (el) el.textContent = text;
  }

  // --- Аудио-уведомления (встроенный генератор WAV без внешних файлов) ---
  var isSoundEnabled = localStorage.getItem('jotchat_sound') !== '0';
  var notificationAudio = null;

  function buildNotificationWavDataUrl() {
    var sampleRate = 22050;
    var durationSec = 0.28;
    var numSamples = Math.floor(sampleRate * durationSec);
    var buffer = new ArrayBuffer(44 + numSamples * 2);
    var view = new DataView(buffer);

    function writeStr(offset, str) {
      for (var i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    }

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + numSamples * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, numSamples * 2, true);

    for (var i = 0; i < numSamples; i++) {
      var t = i / sampleRate;
      var freq = t < 0.11 ? 659.25 : 880.0;
      var localT = t < 0.11 ? t : (t - 0.11);
      var env = Math.exp(-localT * 18);
      var sample = Math.sin(2 * Math.PI * freq * t) * env * 0.35;
      view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 32767, true);
    }

    var bytes = new Uint8Array(buffer);
    var bin = '';
    for (var j = 0; j < bytes.length; j++) bin += String.fromCharCode(bytes[j]);
    return 'data:audio/wav;base64,' + btoa(bin);
  }

  function initNotificationAudio() {
    if (!notificationAudio) {
      notificationAudio = new Audio(buildNotificationWavDataUrl());
      notificationAudio.preload = 'auto';
    }
    return notificationAudio;
  }

  ['click', 'touchstart', 'keydown'].forEach(function(evtName) {
    document.addEventListener(evtName, function() {
      var audio = initNotificationAudio();
      audio.muted = true;
      audio.play().then(function() {
        audio.pause();
        audio.currentTime = 0;
        audio.muted = false;
      }).catch(function() {
        audio.muted = false;
      });
    }, { once: true, passive: true });
  });

  function updateSoundButtonUI() {
    var onEl = document.getElementById('soundIconOn');
    var offEl = document.getElementById('soundIconOff');
    if (onEl) onEl.style.display = isSoundEnabled ? 'block' : 'none';
    if (offEl) offEl.style.display = isSoundEnabled ? 'none' : 'block';
  }

  function playIncomingSound() {
    if (!isSoundEnabled) return;
    try {
      var audio = initNotificationAudio();
      audio.muted = false;
      audio.currentTime = 0;
      audio.play().catch(function(err) {
        console.warn('Audio play blocked:', err);
      });
    } catch (e) {}
  }

  // --- Форматирование времени и дат ---
  function formatTime(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  var MONTHS_GENITIVE = [
    'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
    'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'
  ];

  function getDayStartTs(ts) {
    var d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }

  function formatDateSeparator(ts) {
    if (!ts) return '';
    var todayStart = getDayStartTs(Date.now());
    var msgDayStart = getDayStartTs(ts);
    var diffDays = Math.round((todayStart - msgDayStart) / 86400000);

    if (diffDays === 0) return 'СЕГОДНЯ';
    if (diffDays === 1) return 'ВЧЕРА';

    var d = new Date(ts);
    var label = d.getDate() + ' ' + MONTHS_GENITIVE[d.getMonth()].toUpperCase();
    if (d.getFullYear() !== new Date().getFullYear()) {
      label += ' ' + d.getFullYear();
    }
    return label;
  }

  function formatChatListTime(ts) {
    if (!ts) return '';
    var todayStart = getDayStartTs(Date.now());
    var msgDayStart = getDayStartTs(ts);
    var diffDays = Math.round((todayStart - msgDayStart) / 86400000);

    if (diffDays === 0) return formatTime(ts);
    if (diffDays === 1) return 'ВЧЕРА ' + formatTime(ts);

    var d = new Date(ts);
    var label = d.getDate() + ' ' + MONTHS_GENITIVE[d.getMonth()];
    if (d.getFullYear() !== new Date().getFullYear()) {
      label += ' ' + d.getFullYear();
    }
    return label;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function setAvatarContent(el, nameOrAddr, avatarDataUrl) {
    if (!el) return;
    if (avatarDataUrl) {
      el.innerHTML = '<img src="' + avatarDataUrl + '" alt="">';
    } else {
      el.textContent = (nameOrAddr || '?').charAt(0).toUpperCase();
    }
  }


    // Сжатие фото-обоев до ширины 1080px WebP
  function compressWallpaperToWebP(file) {
    return new Promise(function(resolve, reject) {
      var reader = new FileReader();
      reader.onload = function(e) {
        var img = new Image();
        img.onload = function() {
          var maxW = 1080;
          var scale = img.width > maxW ? (maxW / img.width) : 1;
          var w = Math.round(img.width * scale);
          var h = Math.round(img.height * scale);

          var canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          canvas.getContext('2d').drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/webp', 0.78));
        };
        img.onerror = reject;
        img.src = e.target.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function applySavedWallpaper() {
    var box = document.getElementById('messagesContainer');
    if (!box) return;

    var wpMode = localStorage.getItem('jotchat_wallpaper') || 'none';
     box.classList.remove('wp-ocean', 'wp-emerald', 'wp-sunset', 'wp-sand', 'wp-tg-space', 'wp-tg-botanic', 'has-wallpaper');

    box.style.backgroundImage = '';

    if (wpMode === 'custom') {
      var mediaRec = await window.JotChat.DB.getMedia('chat_wallpaper_custom');
      if (mediaRec && mediaRec.dataUrl) {
        box.style.backgroundImage = 'url("' + mediaRec.dataUrl + '")';
        box.classList.add('has-wallpaper');
      }
    } else if (wpMode !== 'none') {
      box.classList.add(wpMode, 'has-wallpaper');
    }

    document.querySelectorAll('.wp-swatch').forEach(function(sw) {
      sw.classList.toggle('active', sw.getAttribute('data-wp') === wpMode);
    });
  }

  

  // Прямая запись обновлённого контакта (алиас / аватар) в IndexedDB
  function saveContactDirect(contactObj) {
    return new Promise(function(resolve) {
      var req = indexedDB.open('JotChatLocalDB', 1);
      req.onsuccess = function(e) {
        var tx = e.target.result.transaction('contacts', 'readwrite');
        tx.objectStore('contacts').put(contactObj);
        tx.oncomplete = resolve;
      };
      req.onerror = function() { resolve(); };
    });
  }

  // 1. Рендер левого списка диалогов, контактов и глобального поиска по сообщениям
  async function renderChatList(filterQuery) {
    var DB = window.JotChat.DB;
    var listEl = document.getElementById('chatList');
    if (!listEl) return;

    var q = (filterQuery || '').trim().toLowerCase();
    var chats = await DB.getAllChats();
    var contacts = await DB.getAllContacts();
    var profile = await DB.getProfile();

    var map = {};
    chats.forEach(function(c) { map[c.chatId] = Object.assign({}, c); });

    contacts.forEach(function(cnt) {
      if (!map[cnt.addr]) {
        map[cnt.addr] = {
          chatId: cnt.addr,
          title: cnt.name,
          lastMessage: 'Нет сообщений',
          lastAt: cnt.addedAt || 0,
          unreadCount: 0,
          avatarUrl: cnt.avatarUrl || ''
        };
      } else {
        map[cnt.addr].title = cnt.name || map[cnt.addr].title;
        map[cnt.addr].avatarUrl = cnt.avatarUrl || '';
      }
    });

    if (profile) {
      if (!map[profile.addr]) {
        map[profile.addr] = {
          chatId: profile.addr,
          title: 'Избранное',
          lastMessage: 'Личное облачное хранилище',
          lastAt: profile.createdAt || 0,
          unreadCount: 0,
          avatarUrl: profile.avatarUrl || ''
        };
      } else {
        map[profile.addr].title = 'Избранное';
        map[profile.addr].avatarUrl = profile.avatarUrl || '';
      }
    }

    var items = Object.values(map).sort(function(a, b) {
      return (b.lastAt || 0) - (a.lastAt || 0);
    });

    if (q) {
      items = items.filter(function(item) {
        return (item.title || '').toLowerCase().indexOf(q) !== -1 ||
               (item.chatId || '').toLowerCase().indexOf(q) !== -1;
      });
    }

    var html = items.map(function(item) {
      var isActive = (item.chatId === currentChatId);
      var letter = (item.title || item.chatId || '?').charAt(0).toUpperCase();
      var avatarInner = item.avatarUrl
        ? '<img src="' + item.avatarUrl + '" alt="">'
        : escapeHtml(letter);
      var badge = item.unreadCount > 0
        ? '<span class="unread-badge">' + item.unreadCount + '</span>'
        : '';

      return (
        '<div class="chat-item ' + (isActive ? 'active' : '') + '" data-chat-id="' + escapeHtml(item.chatId) + '">' +
          '<div class="avatar">' + avatarInner + '</div>' +
          '<div class="chat-meta">' +
            '<div class="chat-top">' +
              '<span class="chat-title">' + escapeHtml(item.title || item.chatId) + '</span>' +
              '<span class="chat-time">' + (item.lastAt ? formatChatListTime(item.lastAt) : '') + '</span>' +
            '</div>' +
            '<div class="chat-bottom">' +
              '<span class="chat-preview">' + escapeHtml(item.lastMessage || '') + '</span>' +
              badge +
            '</div>' +
          '</div>' +
        '</div>'
      );
    }).join('');

    // Глобальный полнотекстовый поиск по всем сообщениям в IndexedDB (от 2 символов)
    if (q.length >= 2 && typeof DB.searchAllMessages === 'function') {
      var foundMsgs = await DB.searchAllMessages(q);
      if (foundMsgs.length > 0) {
        html += '<div class="search-section-label">Найдено в сообщениях (' + foundMsgs.length + ')</div>';
        html += foundMsgs.map(function(m) {
          var chatObj = map[m.chatId];
          var chatTitle = chatObj ? chatObj.title : m.chatId.split('@')[0];
          var letter = (chatTitle || '?').charAt(0).toUpperCase();
          var avatarInner = (chatObj && chatObj.avatarUrl)
            ? '<img src="' + chatObj.avatarUrl + '" alt="">'
            : escapeHtml(letter);

          return (
            '<div class="chat-item search-msg-hit" data-chat-id="' + escapeHtml(m.chatId) + '" data-target-msg-id="' + escapeHtml(m.id) + '">' +
              '<div class="avatar">' + avatarInner + '</div>' +
              '<div class="chat-meta">' +
                '<div class="chat-top">' +
                  '<span class="chat-title">' + escapeHtml(chatTitle) + '</span>' +
                  '<span class="chat-time">' + formatChatListTime(m.sentAt) + '</span>' +
                '</div>' +
                '<div class="chat-bottom">' +
                  '<span class="chat-preview">' + escapeHtml(m.text) + '</span>' +
                '</div>' +
              '</div>' +
            '</div>'
          );
        }).join('');
      }
    }

    listEl.innerHTML = html;

    listEl.querySelectorAll('.chat-item').forEach(function(el) {
      el.onclick = async function() {
        var targetChat = el.getAttribute('data-chat-id');
        var targetMsgId = el.getAttribute('data-target-msg-id');
        await openChat(targetChat);
        if (targetMsgId) {
          setTimeout(function() {
            var msgEl = document.querySelector('[data-msg-id="' + targetMsgId + '"]');
            if (msgEl) {
              msgEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
              msgEl.style.background = 'rgba(51, 144, 236, 0.25)';
              setTimeout(function() { msgEl.style.background = ''; }, 1600);
            }
          }, 120);
        }
      };
    });
  }


  function pushNavState(viewName) {
    try {
      if (!history.state || history.state.view !== viewName) {
        history.pushState({ view: viewName }, '');
      }
    } catch (e) {}
  }

  function closeActiveChatUI() {
    currentChatId = null;
    window.JotChat.Sync.setActiveChat(null);
    setReplyTarget(null);
    setEditTarget(null);
    pendingAttachments = [];
    renderPendingAttachments();
    cancelVoiceRecording();
    setComposerFullscreen(false);
    document.getElementById('appShell').classList.remove('chat-open');
    renderChatList(document.getElementById('chatSearchInput').value);
  }




   // 2. Открытие диалога и рендер истории сообщений
  async function openChat(chatId) {
    var DB = window.JotChat.DB;
    setReplyTarget(null);
    pendingAttachments = [];
    renderPendingAttachments();
    pinnedCycleIndex = 0;
    currentChatId = chatId;

    await window.JotChat.Sync.setActiveChat(chatId);

    document.getElementById('appShell').classList.add('chat-open');
    pushNavState('chat');
    document.getElementById('emptyChatState').style.display = 'none';
    document.getElementById('activeChatBox').style.display = 'flex';

    var profile = await DB.getProfile();
    var contacts = await DB.getAllContacts();
    var contact = contacts.find(function(c) { return c.addr === chatId; });
    var isSavedMessages = (profile && chatId === profile.addr);

    var title = isSavedMessages
      ? 'Избранное'
      : (contact ? contact.name : chatId.split('@')[0]);

    var avatarUrl = isSavedMessages
? (profile.avatarUrl || '')
: (contact ? (contact.avatarUrl || '') : '');
document.getElementById('headerTitle').textContent = title;
document.getElementById('headerSub').textContent = chatId + ' • E2EE';
setAvatarContent(document.getElementById('headerAvatar'), title, avatarUrl);
await renderChatList(document.getElementById('chatSearchInput').value);
    await renderMessages(chatId, { forceBottom: true });

}

  async function openForwardModal(msgToForward) {
    if (!msgToForward) return;
    var DB = window.JotChat.DB;
    var profile = await DB.getProfile();
    var contacts = await DB.getAllContacts();
    var listEl = document.getElementById('forwardTargetsList');
    if (!listEl) return;

    var targets = [];
    if (profile) {
      targets.push({
        chatId: profile.addr,
        title: 'Избранное',
        avatarUrl: profile.avatarUrl || ''
      });
    }
    contacts.forEach(function(c) {
      targets.push({
        chatId: c.addr,
        title: c.name || c.addr.split('@')[0],
        avatarUrl: c.avatarUrl || ''
      });
    });

    listEl.innerHTML = '';
    targets.forEach(function(t) {
      var row = document.createElement('div');
      row.className = 'forward-target-item';

      var av = document.createElement('div');
      av.className = 'avatar';
      av.style.cssText = 'width:34px; height:34px; font-size:14px;';
      setAvatarContent(av, t.title, t.avatarUrl);

      var nameEl = document.createElement('div');
      nameEl.style.cssText = 'font-weight:500; font-size:14px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;';
      nameEl.textContent = t.title;

      row.appendChild(av);
      row.appendChild(nameEl);

      row.onclick = async function() {
        document.getElementById('forwardModal').classList.remove('open');
        var authorName = msgToForward.fromName || (msgToForward.from ? msgToForward.from.split('@')[0] : 'Пользователь');

        // Подготавливаем вложения из локального кэша media, если пересылается фото
        var fwdAttachments = [];
        if (Array.isArray(msgToForward.attachments)) {
          for (var i = 0; i < msgToForward.attachments.length; i++) {
            var att = msgToForward.attachments[i];
            var mediaRec = att.hash ? await DB.getMedia(att.hash) : null;
            var b64 = att.dataBase64 || (mediaRec && mediaRec.dataUrl ? mediaRec.dataUrl.split(',')[1] : '');
            if (b64) {
              fwdAttachments.push({
                type: att.type || 'image/webp',
                hash: att.hash,
                name: att.name || 'photo.webp',
                dataBase64: b64
              });
            }
          }
        }

        try {
          await openChat(t.chatId);
          await window.JotChat.Sync.sendMessage(t.chatId, {
            type: fwdAttachments.length > 0 ? 'image' : 'text',
            text: msgToForward.text || '',
            forwardedFrom: authorName,
            attachments: fwdAttachments
          });
          setStatus('Сообщение переслано');
        } catch (e) {
          setStatus('Ошибка пересылки: ' + (e.message || e));
        }
      };

      listEl.appendChild(row);
    });

    pushNavState('modal');
    document.getElementById('forwardModal').classList.add('open');
  }



  
// --- Контекстное меню, ответы и закреплённые сообщения ---
function closeMsgContextMenu() {
var menu = document.getElementById('msgContextMenu');
if (menu) menu.classList.remove('open');
contextTargetMsg = null;
}
function getChatPinnedIds(chat) {
if (!chat) return [];
if (Array.isArray(chat.pinnedMsgIds)) return chat.pinnedMsgIds;
if (chat.pinnedMsgId) return [chat.pinnedMsgId];
return [];
}

  
  async function openMsgContextMenu(e, msg) {
    if (e && e.preventDefault) e.preventDefault();
    contextTargetMsg = msg;
    var menu = document.getElementById('msgContextMenu');
    if (!menu) return;

    var profile = await window.JotChat.DB.getProfile();
    var isOut = profile && (msg.from === profile.addr || msg.isSelfCopy);
    var canEdit = isOut && !!msg.text && msg.status !== 'error' && msg.sentAt && (Date.now() - msg.sentAt <= EDIT_WINDOW_MS);

    var editBtn = document.getElementById('ctxEditBtn');
    if (editBtn) editBtn.style.display = canEdit ? 'flex' : 'none';
    document.getElementById('ctxCopyBtn').style.display = msg.text ? 'flex' : 'none';

    var chats = await window.JotChat.DB.getAllChats();
    var chat = chats.find(function(c) { return c.chatId === currentChatId; });
    var pinnedIds = getChatPinnedIds(chat);
    var isAlreadyPinned = pinnedIds.indexOf(msg.id) !== -1;
    var pinLabel = document.getElementById('ctxPinLabel');
    if (pinLabel) pinLabel.textContent = isAlreadyPinned ? 'Открепить' : 'Закрепить';

    menu.classList.add('open');

    var clientX = (e.touches && e.touches[0]) ? e.touches[0].clientX : (e.clientX || 100);
    var clientY = (e.touches && e.touches[0]) ? e.touches[0].clientY : (e.clientY || 100);

    var menuW = menu.offsetWidth || 180;
    var menuH = menu.offsetHeight || 195;
    var left = Math.min(clientX, window.innerWidth - menuW - 12);
    var top = Math.min(clientY, window.innerHeight - menuH - 12);

    menu.style.left = Math.max(12, left) + 'px';
    menu.style.top = Math.max(12, top) + 'px';
  }



  
async function updatePinnedBanner(chatId) {
var banner = document.getElementById('pinnedBanner');
if (!banner || !chatId) return;
var chats = await window.JotChat.DB.getAllChats();
var chat = chats.find(function(c) { return c.chatId === chatId; });
var pinnedIds = getChatPinnedIds(chat);
if (pinnedIds.length === 0) {
banner.classList.remove('open');
return;
}
var msgs = await window.JotChat.DB.getMessagesByChat(chatId);
var validPinnedMsgs = pinnedIds
.map(function(id) { return msgs.find(function(m) { return m.id === id; }); })
.filter(Boolean);
if (validPinnedMsgs.length === 0) {
banner.classList.remove('open');
return;
}
if (pinnedCycleIndex >= validPinnedMsgs.length) {
pinnedCycleIndex = validPinnedMsgs.length - 1;
}
var currentPinned = validPinnedMsgs[pinnedCycleIndex];
var stackEl = document.getElementById('pinnedBarsStack');
if (stackEl) {
stackEl.innerHTML = '';
var visibleCount = Math.min(validPinnedMsgs.length, 4);
var activeSeg = pinnedCycleIndex % visibleCount;
for (var s = 0; s < visibleCount; s++) {
var seg = document.createElement('div');
seg.className = 'pinned-bar-segment' + (s === activeSeg ? ' active' : '');
stackEl.appendChild(seg);
}
}
var titleEl = document.getElementById('pinnedBannerTitle');
if (titleEl) {
titleEl.textContent = validPinnedMsgs.length > 1
? 'Закреплённое сообщение #' + (pinnedCycleIndex + 1) + ' из ' + validPinnedMsgs.length
: 'Закреплённое сообщение';
}
document.getElementById('pinnedBannerText').textContent = currentPinned.text || '📎 Вложение';
banner.classList.add('open');
banner.onclick = async function(e) {
if (e.target.closest('#unpinMsgBtn')) return;
var targetEl = document.querySelector('[data-msg-id="' + currentPinned.id + '"]');
if (targetEl) targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
if (validPinnedMsgs.length > 1) {
pinnedCycleIndex = (pinnedCycleIndex + 1) % validPinnedMsgs.length;
await updatePinnedBanner(chatId);
}
};
document.getElementById('unpinMsgBtn').onclick = async function(e) {
e.stopPropagation();
chat.pinnedMsgIds = validPinnedMsgs
.filter(function(m) { return m.id !== currentPinned.id; })
.map(function(m) { return m.id; });
delete chat.pinnedMsgId;
await window.JotChat.DB.saveChat(chat);
await updatePinnedBanner(chatId);
};
}
  
  function setReplyTarget(msg) {
    activeReplyMsg = msg;
    if (msg) activeEditMsg = null;
    var bar = document.getElementById('composerReplyBar');
    if (!msg) {
      bar.classList.remove('open');
      return;
    }
    document.getElementById('replyBarAuthor').textContent = 'Ответ для ' + (msg.fromName || msg.from.split('@')[0]);
    document.getElementById('replyBarText').textContent = msg.text || '📎 Вложение';
    bar.classList.add('open');
    document.getElementById('messageInput').focus();
  }


  function renderPendingAttachments() {
    var bar = document.getElementById('composerAttachmentsBar');
    if (!bar) return;

    if (pendingAttachments.length === 0) {
      bar.classList.remove('open');
      bar.innerHTML = '';
      return;
    }

    bar.classList.add('open');
    bar.innerHTML = pendingAttachments.map(function(att, idx) {
      var ext = (att.name.split('.').pop() || 'FILE').slice(0, 4);
      var visual = att.isImagePreview && att.previewUrl
        ? '<img class="att-chip-thumb" src="' + att.previewUrl + '" alt="">'
        : '<div class="att-chip-icon">' + escapeHtml(ext) + '</div>';

      return (
        '<div class="att-chip">' +
          visual +
          '<div class="att-chip-info">' +
            '<div class="att-chip-name" title="' + escapeHtml(att.name) + '">' + escapeHtml(att.name) + '</div>' +
            '<div class="att-chip-size">' + formatFileSize(att.size) + '</div>' +
          '</div>' +
          '<button type="button" class="att-chip-remove" data-att-idx="' + idx + '" title="Убрать">✕</button>' +
        '</div>'
      );
    }).join('');

    bar.querySelectorAll('.att-chip-remove').forEach(function(btn) {
      btn.onclick = function() {
        var removeIdx = Number(btn.getAttribute('data-att-idx'));
        pendingAttachments.splice(removeIdx, 1);
        renderPendingAttachments();
      };
    });
  }

  async function handleFilesSelected(fileList) {
    if (!fileList || fileList.length === 0) return;

    for (var i = 0; i < fileList.length; i++) {
      if (pendingAttachments.length >= MAX_ATTACHMENTS_COUNT) {
        alert('Можно прикрепить не более ' + MAX_ATTACHMENTS_COUNT + ' файлов за одно сообщение');
        break;
      }

      var file = fileList[i];
      var err = validateAttachmentFile(file);
      if (err) {
        alert(err);
        continue;
      }

      var currentTotal = pendingAttachments.reduce(function(sum, a) { return sum + (a.size || 0); }, 0);
      if (currentTotal + file.size > MAX_TOTAL_BATCH_BYTES) {
        alert('Суммарный размер вложений в одном сообщении не должен превышать 30 МБ');
        break;
      }

      setStatus('Подготовка файла ' + file.name + '...');
      try {
        var preparedItem = await prepareAttachmentItem(file);
        pendingAttachments.push(preparedItem);
        renderPendingAttachments();
      } catch (e) {
        alert('Не удалось обработать файл «' + file.name + '»: ' + (e.message || e));
      }
    }
    setStatus('Онлайн • E2EE активно');
  }

  

  function setEditTarget(msg) {
    activeEditMsg = msg;
    if (msg) activeReplyMsg = null;
    var bar = document.getElementById('composerReplyBar');
    var input = document.getElementById('messageInput');
    if (!msg) {
      bar.classList.remove('open');
      return;
    }
    document.getElementById('replyBarAuthor').textContent = 'Редактирование сообщения';
    document.getElementById('replyBarText').textContent = msg.text || '';
    bar.classList.add('open');
    input.value = msg.text || '';
    autoResizeComposer();
    input.focus();
  }



  
  async function renderMessages(chatId, options) {
    if (!chatId || chatId !== currentChatId) return;
    options = options || {};
    var DB = window.JotChat.DB;
    var profile = await DB.getProfile();
    var msgs = await DB.getMessagesByChat(chatId);
    var container = document.getElementById('messagesContainer');
    if (!container || chatId !== currentChatId) return;

    // Запоминаем, находился ли пользователь в самом низу ленты до перерисовки
    var prevScrollTop = container.scrollTop;
    var prevScrollHeight = container.scrollHeight;
    var wasAtBottom = (prevScrollHeight - prevScrollTop - container.clientHeight) < 90;

    await updatePinnedBanner(chatId);

    // Собираем весь DOM в невидимый фрагмент (без мигания живой ленты)
    var frag = document.createDocumentFragment();
    var lastDayStart = null;

    for (var i = 0; i < msgs.length; i++) {
      var m = msgs[i];

      if (m.sentAt) {
        var currentDayStart = getDayStartTs(m.sentAt);
        if (currentDayStart !== lastDayStart) {
          var divider = document.createElement('div');
          divider.className = 'date-divider';
          divider.textContent = formatDateSeparator(m.sentAt);
          frag.appendChild(divider);
          lastDayStart = currentDayStart;
        }
      }

      var isOut = profile && (m.status !== 'received') && (m.from === profile.addr || m.isSelfCopy);

      var row = document.createElement('div');
      row.className = 'msg-row ' + (isOut ? 'out' : 'in');
      row.setAttribute('data-msg-id', m.id);

      var bubble = document.createElement('div');
      bubble.className = 'msg-bubble';

      (function(msgObj, bubbleEl) {
        bubbleEl.oncontextmenu = function(e) {
          openMsgContextMenu(e, msgObj);
        };
        var pressTimer = null;
        bubbleEl.addEventListener('touchstart', function(e) {
          pressTimer = setTimeout(function() {
            openMsgContextMenu(e, msgObj);
          }, 500);
        }, { passive: false });
        bubbleEl.addEventListener('touchend', function() { clearTimeout(pressTimer); });
        bubbleEl.addEventListener('touchmove', function() { clearTimeout(pressTimer); });
      })(m, bubble);

      if (m.forwardedFrom) {
        var fwdDiv = document.createElement('div');
        fwdDiv.className = 'forwarded-label';
        fwdDiv.textContent = '↪ Переслано от ' + m.forwardedFrom;
        bubble.appendChild(fwdDiv);
      }

      if (m.replyTo && m.replyTo.id) {
        var qBox = document.createElement('div');
        qBox.className = 'reply-quote-box';
        qBox.innerHTML =
          '<div class="reply-quote-author">' + escapeHtml(m.replyTo.author || '') + '</div>' +
          '<div class="reply-quote-text">' + escapeHtml(m.replyTo.text || '📎 Вложение') + '</div>';
        (function(replyId) {
          qBox.onclick = function(e) {
            e.stopPropagation();
            var targetEl = document.querySelector('[data-msg-id="' + replyId + '"]');
            if (targetEl) targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          };
        })(m.replyTo.id);
        bubble.appendChild(qBox);
      }

      if (Array.isArray(m.attachments)) {
        for (var a = 0; a < m.attachments.length; a++) {
          var att = m.attachments[a];
          var mediaRec = att.hash ? await DB.getMedia(att.hash) : null;
          var mime = att.type || (mediaRec && mediaRec.mimeType) || 'application/octet-stream';
          var fileName = att.name || (mediaRec && mediaRec.name) || 'file';
          var fileSize = att.size || 0;
          var src = (mediaRec && mediaRec.dataUrl) || (att.dataBase64 ? 'data:' + mime + ';base64,' + att.dataBase64 : '');

          if (!src) continue;

          var isRenderableImage = mime.indexOf('image/') === 0 &&
                                  mime.indexOf('heic') === -1 &&
                                  mime.indexOf('heif') === -1;
          var isAudioNote = mime.indexOf('audio/') === 0;

          if (isRenderableImage) {
            (function(imgSrc) {
              var img = document.createElement('img');
              img.className = 'msg-img';
              img.src = imgSrc;
              img.onclick = function() {
                document.getElementById('lightboxImg').src = imgSrc;
                pushNavState('modal');
                document.getElementById('lightboxModal').classList.add('open');
              };
              bubble.appendChild(img);
            })(src);
          } else if (isAudioNote) {
            (function(audioSrc, durLabel) {
              var card = document.createElement('div');
              card.className = 'voice-player-card';

              var playBtn = document.createElement('button');
              playBtn.type = 'button';
              playBtn.className = 'voice-play-btn';
              playBtn.textContent = '▶';

              var trackWrap = document.createElement('div');
              trackWrap.className = 'voice-track-wrap';

              var progBar = document.createElement('div');
              progBar.className = 'voice-progress-bar';
              var progFill = document.createElement('div');
              progFill.className = 'voice-progress-fill';
              progBar.appendChild(progFill);

              var durText = document.createElement('div');
              durText.className = 'voice-duration-text';
              durText.textContent = durLabel || 'Голосовое сообщение';

              trackWrap.appendChild(progBar);
              trackWrap.appendChild(durText);
              card.appendChild(playBtn);
              card.appendChild(trackWrap);

              var audio = new Audio(audioSrc);
              playBtn.onclick = function(e) {
                e.stopPropagation();
                if (audio.paused) {
                  audio.play().catch(function() {});
                  playBtn.textContent = '❚❚';
                } else {
                  audio.pause();
                  playBtn.textContent = '▶';
                }
              };
              audio.ontimeupdate = function() {
                if (audio.duration && isFinite(audio.duration)) {
                  var pct = Math.min(100, (audio.currentTime / audio.duration) * 100);
                  progFill.style.width = pct + '%';
                  var sec = Math.floor(audio.currentTime);
                  durText.textContent = ('0' + Math.floor(sec / 60)).slice(-2) + ':' + ('0' + (sec % 60)).slice(-2);
                }
              };
              audio.onended = function() {
                playBtn.textContent = '▶';
                progFill.style.width = '0%';
                durText.textContent = durLabel || 'Голосовое сообщение';
              };
              progBar.onclick = function(e) {
                e.stopPropagation();
                if (audio.duration && isFinite(audio.duration)) {
                  var rect = progBar.getBoundingClientRect();
                  audio.currentTime = ((e.clientX - rect.left) / rect.width) * audio.duration;
                }
              };

              bubble.appendChild(card);
            })(src, att.duration || '');
          } else {
            var extLabel = (fileName.split('.').pop() || 'FILE').slice(0, 4);
            var fileLink = document.createElement('a');
            fileLink.className = 'msg-file-card';
            fileLink.href = src;
            fileLink.download = fileName;
            fileLink.innerHTML =
              '<div class="msg-file-badge">' + escapeHtml(extLabel) + '</div>' +
              '<div class="msg-file-meta">' +
                '<div class="msg-file-name" title="' + escapeHtml(fileName) + '">' + escapeHtml(fileName) + '</div>' +
                '<div class="msg-file-size">' + (fileSize ? formatFileSize(fileSize) + ' • ' : '') + 'Скачать</div>' +
              '</div>';
            bubble.appendChild(fileLink);
          }
        }
      }

      if (m.text) {
        var textDiv = document.createElement('div');
        if (typeof renderRichInline === 'function') {
          renderRichInline(textDiv, m.text, true);
        } else {
          textDiv.textContent = m.text;
        }
        bubble.appendChild(textDiv);
      }

      if (m.reactions && typeof m.reactions === 'object') {
        var counts = {};
        var myReact = profile ? m.reactions[profile.addr] : null;
        Object.keys(m.reactions).forEach(function(senderAddr) {
          var em = m.reactions[senderAddr];
          if (em) counts[em] = (counts[em] || 0) + 1;
        });
        var emojis = Object.keys(counts);
        if (emojis.length > 0) {
          var reactRow = document.createElement('div');
          reactRow.className = 'msg-reactions-row';
          emojis.forEach(function(em) {
            var pill = document.createElement('button');
            pill.type = 'button';
            pill.className = 'reaction-pill' + (myReact === em ? ' mine' : '');
            pill.textContent = em + (counts[em] > 1 ? ' ' + counts[em] : '');
            (function(msgIdToReact, emojiChar) {
              pill.onclick = function(e) {
                e.stopPropagation();
                window.JotChat.Sync.toggleReaction(chatId, msgIdToReact, emojiChar);
              };
            })(m.id, em);
            reactRow.appendChild(pill);
          });
          bubble.appendChild(reactRow);
        }
      }

      var footer = document.createElement('div');
      footer.className = 'msg-footer';

      var timeSpan = document.createElement('span');
      timeSpan.style.cssText = 'display:inline-flex; align-items:center; gap:3px;';
      var timeStr = (m.editedAt ? 'изм. ' : '') + formatTime(m.sentAt);

      if (isOut) {
        var outSvg = '';
        if (m.status === 'sending') {
          outSvg = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 15"/></svg>';
        } else if (m.status === 'error') {
          outSvg = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#ff6b6b" stroke-width="2"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';
        } else if (m.status === 'read') {
          outSvg = '<svg width="16" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" title="Прочитано"><polyline points="18 6 7 17 2 12"/><polyline points="22 10 13.5 18.5 11 16"/></svg>';
        } else {
          outSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" title="Отправлено"><polyline points="20 6 9 17 4 12"/></svg>';
        }
        timeSpan.innerHTML = timeStr + ' ' + outSvg;
      } else if (m.verified) {
        var lockSvg = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" title="Подпись ECDSA подтверждена"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
        timeSpan.innerHTML = timeStr + ' ' + lockSvg;
      } else {
        timeSpan.textContent = timeStr;
      }
      footer.appendChild(timeSpan);

      if (isOut && m.status === 'error') {
        var retryBtn = document.createElement('button');
        retryBtn.textContent = '↻ Повторить';
        retryBtn.title = m.errorText || 'Повторить отправку';
        retryBtn.style.cssText = 'background:rgba(229,57,53,0.18); color:#ff6b6b; border:1px solid rgba(229,57,53,0.4); border-radius:6px; padding:1px 6px; font-size:11px; cursor:pointer; margin-left:4px;';
        (function(idToRetry) {
          retryBtn.onclick = async function(e) {
            e.stopPropagation();
            retryBtn.disabled = true;
            try {
              await window.JotChat.Sync.retryMessage(idToRetry);
              setStatus('Сообщение отправлено');
            } catch (err) {
              setStatus('Ошибка повторной отправки: ' + (err.message || err));
            }
          };
        })(m.id);
        footer.appendChild(retryBtn);
      }

      bubble.appendChild(footer);
      row.appendChild(bubble);
      frag.appendChild(row);
    }

    // Атомарная замена DOM без пустого кадра
    container.replaceChildren(frag);

    // Прокручиваем вниз только при открытии чата или если пользователь был внизу ленты
    if (options.forceBottom || wasAtBottom) {
      container.scrollTop = container.scrollHeight;
    } else {
      container.scrollTop = prevScrollTop;
    }
  }






  
// --- Авторост поля ввода и полноэкранный режим ---
function autoResizeComposer() {
var input = document.getElementById('messageInput');
var composer = document.getElementById('composerBox');
var expandBtn = document.getElementById('expandComposerBtn');
if (!input) return;
if (composer && composer.classList.contains('fullscreen')) {
input.style.height = '';
if (expandBtn) expandBtn.style.display = 'none';
return;
}
input.style.height = '38px';
var nextHeight = Math.min(input.scrollHeight, 132);
input.style.height = Math.max(38, nextHeight) + 'px';
if (expandBtn) {
expandBtn.style.display = input.scrollHeight > 75 ? 'inline-flex' : 'none';
}
}
function setComposerFullscreen(isFull) {
var composer = document.getElementById('composerBox');
var input = document.getElementById('messageInput');
if (!composer) return;
composer.classList.toggle('fullscreen', isFull);
if (isFull) {
pushNavState('composer_full');
}
autoResizeComposer();
if (input) input.focus();
}
  
// 3. Отправка текста или сжатого WebP-фото
  
  async function handleSendText() {
    var input = document.getElementById('messageInput');
    var text = input.value.trim();
    if (!text || !currentChatId) return;

    // Если активен режим редактирования сообщения
    if (activeEditMsg) {
      var msgToEdit = activeEditMsg;
      if (Date.now() - msgToEdit.sentAt > EDIT_WINDOW_MS) {
        alert('Время редактирования (15 минут) истекло');
        setEditTarget(null);
        input.value = '';
        autoResizeComposer();
        return;
      }

      input.value = '';
      setComposerFullscreen(false);
      autoResizeComposer();
      setEditTarget(null);

      try {
        await window.JotChat.Sync.editMessage(currentChatId, msgToEdit.id, text);
        setStatus('Сообщение изменено');
      } catch (e) {
        setStatus('Ошибка редактирования: ' + (e.message || e));
      }
      return;
    }

var replyPayload = activeReplyMsg ? {
      id: activeReplyMsg.id,
      author: activeReplyMsg.fromName || activeReplyMsg.from.split('@')[0],
      text: activeReplyMsg.text || '📎 Вложение'
    } : null;

    var attachmentsToSend = pendingAttachments.map(function(att) {
      return {
        type: att.type,
        hash: att.hash,
        name: att.name,
        size: att.size,
        dataBase64: att.dataBase64
      };
    });

    input.value = '';
    pendingAttachments = [];
    renderPendingAttachments();
    setComposerFullscreen(false);
    autoResizeComposer();
    setReplyTarget(null);

    try {
      await window.JotChat.Sync.sendMessage(currentChatId, {
        type: attachmentsToSend.length > 0 ? 'file' : 'text',
        text: text,
        replyTo: replyPayload,
        attachments: attachmentsToSend
      });
    } catch (e) {
      setStatus('Ошибка отправки: ' + (e.message || e));
    }
  }


  
async function handleAttachPhoto(file) {
if (!file || !currentChatId) return;
setStatus('Сжатие фото в WebP...');
var compressed = await compressImageToWebP(file);
try {
await window.JotChat.Sync.sendMessage(currentChatId, {
type: 'image',
text: '',
attachments: [{
type: 'image/webp',
hash: compressed.hash,
name: 'photo.webp',
dataBase64: compressed.base64
}]
});
setStatus('Фото отправлено');
} catch (e) {
setStatus('Ошибка отправки фото: ' + (e.message || e));
}
}
// 4. Настройка профиля и облака (Multi-Hub + аватар)
function toggleHubFields(provider) {
document.getElementById('hubYandexFields').style.display = provider === 'yandex' ? 'flex' : 'none';
document.getElementById('hubDropboxFields').style.display = provider === 'dropbox' ? 'flex' : 'none';
document.getElementById('hubGithubFields').style.display = provider === 'github' ? 'flex' : 'none';
var gYd = document.getElementById('guideYandex');
var gDbx = document.getElementById('guideDropbox');
var gGh = document.getElementById('guideGithub');
if (gYd) gYd.style.display = provider === 'yandex' ? 'block' : 'none';
if (gDbx) gDbx.style.display = provider === 'dropbox' ? 'block' : 'none';
if (gGh) gGh.style.display = provider === 'github' ? 'block' : 'none';
}
function readHubFromForm() {
var prov = document.getElementById('hubProvider').value;
var hub = { provider: prov };
if (prov === 'yandex') {
var cidEl = document.getElementById('ydHubClientId');
if (cidEl) hub.clientId = cidEl.value.trim();
hub.token = document.getElementById('ydHubToken').value.trim();
hub.proxy = document.getElementById('ydHubProxy').value.trim();
if (!hub.token) throw new Error('Введите OAuth-токен Яндекс Диска');
} else if (prov === 'dropbox') {
hub.appKey = document.getElementById('dbxHubAppKey').value.trim();
hub.refreshToken = document.getElementById('dbxHubRefresh').value.trim();
if (!hub.appKey || !hub.refreshToken) throw new Error('Заполните App Key и Refresh Token Dropbox');
} else if (prov === 'github') {
hub.owner = document.getElementById('ghHubOwner').value.trim();
hub.repo = document.getElementById('ghHubRepo').value.trim();
hub.token = document.getElementById('ghHubToken').value.trim();
if (!hub.owner || !hub.repo || !hub.token) throw new Error('Заполните Owner, Repo и PAT GitHub');
}
return hub;
}
function updateExtraHubBadge(profile) {
var textEl = document.getElementById('extraHubStatusText');
var clearBtn = document.getElementById('clearExtraHubBtn');
if (!textEl || !clearBtn) return;
var mainName = (profile && profile.myHub && profile.myHub.provider)
? profile.myHub.provider.toUpperCase()
: 'НЕ ЗАДАН';
var extra = (profile && Array.isArray(profile.extraHubs)) ? profile.extraHubs : [];
if (extra.length > 0) {
var extraNames = extra.map(function(h) { return h.provider.toUpperCase(); }).join(', ');
textEl.textContent = 'Основной: ' + mainName + ' • Резерв: ' + extraNames;
clearBtn.style.display = 'inline-flex';
} else {
textEl.textContent = 'Основной: ' + mainName + ' • Резерв: нет';
clearBtn.style.display = 'none';
}
}
async function openProfileModal() {
var profile = await window.JotChat.DB.getProfile();
if (profile) {
document.getElementById('profNick').value = profile.addr.split('@')[0];
document.getElementById('profName').value = profile.name || '';
var hub = profile.myHub || {};
var prov = hub.provider || 'yandex';
document.getElementById('hubProvider').value = prov;
toggleHubFields(prov);
if (prov === 'yandex') {
var ydCidEl = document.getElementById('ydHubClientId');
if (ydCidEl) ydCidEl.value = hub.clientId || '';
document.getElementById('ydHubToken').value = hub.token || '';
document.getElementById('ydHubProxy').value = hub.proxy || '';
} else if (prov === 'dropbox') {
document.getElementById('dbxHubAppKey').value = hub.appKey || '';
document.getElementById('dbxHubRefresh').value = hub.refreshToken || '';
if (profile.publicHub && profile.publicHub.accessToken) {
document.getElementById('dbxPublicWriteToken').value = profile.publicHub.accessToken;
}
} else if (prov === 'github') {
document.getElementById('ghHubOwner').value = hub.owner || '';
document.getElementById('ghHubRepo').value = hub.repo || '';
document.getElementById('ghHubToken').value = hub.token || '';
}
}
var myAvUrl = (profile && profile.avatarUrl) ? profile.avatarUrl : '';
var myAvName = (profile && profile.name) ? profile.name : '?';
setAvatarContent(document.getElementById('myAvatarPreview'), myAvName, myAvUrl);
var clearMyAvBtn = document.getElementById('clearMyAvatarBtn');
if (clearMyAvBtn) clearMyAvBtn.style.display = myAvUrl ? 'inline-flex' : 'none';
var saveBtn = document.getElementById('saveProfileBtn');
if (saveBtn) {
saveBtn.textContent = profile ? 'Сохранить настройки' : 'Сохранить и сгенерировать ключи';
}
updateExtraHubBadge(profile);
pushNavState('modal');
document.getElementById('profileModal').classList.add('open');
}
async function saveProfileSettings() {
var nick = document.getElementById('profNick').value.trim();
var name = document.getElementById('profName').value.trim();
var prov = document.getElementById('hubProvider').value;
var cleanNick = nick.toLowerCase().replace(/[^a-z0-9._-]/g, '');
if (!cleanNick) {
alert('Укажите корректный никнейм (латиница, цифры, точка или дефис)');
return;
}
var myHub = { provider: prov };
var publicHub = null;
if (prov === 'yandex') {
var ydCidEl = document.getElementById('ydHubClientId');
if (ydCidEl) myHub.clientId = ydCidEl.value.trim();
myHub.token = document.getElementById('ydHubToken').value.trim();
myHub.proxy = document.getElementById('ydHubProxy').value.trim();
if (!myHub.token) return alert('Введите OAuth-токен Яндекс Диска');
} else if (prov === 'dropbox') {
myHub.appKey = document.getElementById('dbxHubAppKey').value.trim();
myHub.refreshToken = document.getElementById('dbxHubRefresh').value.trim();
var writeTok = document.getElementById('dbxPublicWriteToken').value.trim();
if (!myHub.appKey || !myHub.refreshToken) return alert('Заполните App Key и Refresh Token Dropbox');
if (writeTok) {
publicHub = { provider: 'dropbox', accessToken: writeTok };
}
} else if (prov === 'github') {
myHub.owner = document.getElementById('ghHubOwner').value.trim();
myHub.repo = document.getElementById('ghHubRepo').value.trim();
myHub.token = document.getElementById('ghHubToken').value.trim();
if (!myHub.owner || !myHub.repo || !myHub.token) return alert('Заполните Owner, Repo и PAT GitHub');
}
var saveBtn = document.getElementById('saveProfileBtn');
if (saveBtn) saveBtn.disabled = true;
try {
var existing = await window.JotChat.DB.getProfile();
var driver = window.JotChat.Drivers[prov];
setStatus('Проверка никнейма в облаке...');
var remoteUser = await driver.checkUserRecord(myHub, cleanNick);
if (remoteUser) {
if (!existing || existing.encPubKey !== remoteUser.encPubKey) {
alert('Никнейм «' + cleanNick + '» уже занят в этом облачном хабе. Выберите другое имя.');
setStatus('Никнейм занят');
return;
}
existing.name = name || cleanNick;
existing.myHub = myHub;
existing.publicHub = publicHub || myHub;
await window.JotChat.DB.saveProfile(existing);
} else {
var profileToSave = existing;
if (!profileToSave) {
profileToSave = await window.JotChat.Protocol.createProfile(cleanNick, name, myHub);
} else {
if (!profileToSave.addr) {
var hubTag = prov === 'github' ? (myHub.owner + '/' + myHub.repo) : (prov + '-hub');
profileToSave.addr = cleanNick + '@' + hubTag;
}
profileToSave.name = name || cleanNick;
profileToSave.myHub = myHub;
}
profileToSave.publicHub = publicHub || myHub;
setStatus('Регистрация никнейма в хабе...');
try {
await driver.registerUserRecord(myHub, cleanNick, {
addr: profileToSave.addr,
name: profileToSave.name,
encPubKey: profileToSave.encPubKey,
signPubKey: profileToSave.signPubKey,
registeredAt: Date.now()
});
} catch (regErr) {
if (regErr.message === 'NICKNAME_TAKEN') {
alert('Этот никнейм только что занял другой пользователь. Выберите другой.');
setStatus('Никнейм занят');
return;
}
throw regErr;
}
await window.JotChat.DB.saveProfile(profileToSave);
}
document.getElementById('profileModal').classList.remove('open');
await renderChatList();
startSyncLoop();
} catch (err) {
console.error(err);
alert('Ошибка подключения к облаку: ' + (err.message || err));
setStatus('Ошибка настройки хаба');
} finally {
if (saveBtn) saveBtn.disabled = false;
}
}

    // 5. Каталог участников текущего хаба
  async function renderHubDirectory() {
    var listBox = document.getElementById('hubUsersList');
    var btn = document.getElementById('loadHubUsersBtn');
    if (!listBox) return;

    var profile = await window.JotChat.DB.getProfile();
    if (!profile || !profile.myHub) {
      alert('Сначала настройте свой облачный хаб в профиле');
      return;
    }

    btn.disabled = true;
    listBox.style.display = 'flex';
    listBox.innerHTML = '<div style="font-size:12.5px; color:var(--text-muted); text-align:center; padding:8px;">Загрузка списка участников...</div>';

    try {
      var driver = window.JotChat.Drivers[profile.myHub.provider];
      var users = await driver.listHubUsers(profile.myHub);

      var others = users.filter(function(u) {
        return u && u.addr && u.addr !== profile.addr && u.encPubKey;
      });

      if (others.length === 0) {
        listBox.innerHTML = '<div style="font-size:12.5px; color:var(--text-muted); text-align:center; padding:8px;">Других участников в этом хабе пока нет</div>';
        return;
      }

      listBox.innerHTML = '';
      others.forEach(function(u) {
        var row = document.createElement('div');
        row.style.cssText = 'display:flex; align-items:center; justify-content:space-between; padding:8px 10px; background:var(--bg); border:1px solid var(--border); border-radius:10px; gap:8px;';

        var info = document.createElement('div');
        info.style.minWidth = '0';
        info.innerHTML =
          '<div style="font-weight:600; font-size:13.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + escapeHtml(u.name || u.addr) + '</div>' +
          '<div style="font-size:11.5px; color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + escapeHtml(u.addr) + '</div>';

        var addBtn = document.createElement('button');
        addBtn.className = 'btn-primary';
        addBtn.style.cssText = 'padding:6px 12px; font-size:12.5px; flex-shrink:0;';
        addBtn.textContent = 'Написать';
        addBtn.onclick = async function() {
          var peerNick = u.addr.split('@')[0];
          var contactHub = Object.assign({}, profile.publicHub || profile.myHub, {
            inboxPath: 'inbox/ch_' + peerNick
          });

          await window.JotChat.DB.saveContact({
            addr: u.addr,
            name: u.name || peerNick,
            encPubKey: u.encPubKey,
            signPubKey: u.signPubKey || null,
            hub: contactHub,
            hubs: [contactHub],
            addedAt: Date.now()
          });
          stopQrCamera();
          document.getElementById('addContactModal').classList.remove('open');
          await renderChatList();
          await openChat(u.addr);
          setStatus('Контакт добавлен из хаба: ' + (u.name || u.addr));
        };

        row.appendChild(info);
        row.appendChild(addBtn);
        listBox.appendChild(row);
      });
    } catch (e) {
      listBox.innerHTML = '<div style="font-size:12.5px; color:var(--danger); text-align:center; padding:8px;">Ошибка загрузки: ' + escapeHtml(e.message || e) + '</div>';
    } finally {
      btn.disabled = false;
    }
  }


  
// 6. Моя QR-визитка, карточка контакта и сканер контактов
async function computeKeyFingerprint(pubKeyB64) {
if (!pubKeyB64) return '—';
try {
var data = new TextEncoder().encode(pubKeyB64);
var hashBuf = await crypto.subtle.digest('SHA-256', data);
var bytes = new Uint8Array(hashBuf).slice(0, 8);
return Array.from(bytes).map(function(b) {
return b.toString(16).toUpperCase().padStart(2, '0');
}).join(':');
} catch (e) {
return '—';
}
}

  
  async function openContactCardModal() {
    if (!currentChatId) return;
    var DB = window.JotChat.DB;
    var profile = await DB.getProfile();

    if (profile && currentChatId === profile.addr) {
      return showMyQrModal();
    }

    var contacts = await DB.getAllContacts();
    var contact = contacts.find(function(c) { return c.addr === currentChatId; });
    if (!contact) return;

    document.getElementById('contactAliasInput').value = contact.name || '';
    document.getElementById('ccAddrVal').textContent = contact.addr;

    var hubsList = (Array.isArray(contact.hubs) && contact.hubs.length > 0)
      ? contact.hubs
      : [contact.hub];
    document.getElementById('ccHubsVal').textContent = hubsList
      .filter(Boolean)
      .map(function(h) { return h.provider.toUpperCase(); })
      .join(' + ');

    document.getElementById('ccFingerprintVal').textContent = await computeKeyFingerprint(contact.encPubKey);

    setAvatarContent(document.getElementById('ccAvatarPreview'), contact.name, contact.avatarUrl || '');
    var clearCcAvBtn = document.getElementById('clearContactAvatarBtn');
    clearCcAvBtn.style.display = contact.avatarUrl ? 'inline-flex' : 'none';

    document.getElementById('pickContactAvatarBtn').onclick = function() {
      document.getElementById('contactAvatarInput').click();
    };

    document.getElementById('contactAvatarInput').onchange = async function(e) {
      var file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      var dataUrl = await compressAvatarToWebP(file, 128);
      contact.avatarUrl = dataUrl;
      await saveContactDirect(contact);
      setAvatarContent(document.getElementById('ccAvatarPreview'), contact.name, dataUrl);
      setAvatarContent(document.getElementById('headerAvatar'), contact.name, dataUrl);
      clearCcAvBtn.style.display = 'inline-flex';
      await renderChatList(document.getElementById('chatSearchInput').value);
      setStatus('Аватар контакта обновлён');
    };

    clearCcAvBtn.onclick = async function() {
      delete contact.avatarUrl;
      await saveContactDirect(contact);
      setAvatarContent(document.getElementById('ccAvatarPreview'), contact.name, '');
      setAvatarContent(document.getElementById('headerAvatar'), contact.name, '');
      clearCcAvBtn.style.display = 'none';
      await renderChatList(document.getElementById('chatSearchInput').value);
      setStatus('Аватар контакта удалён');
    };

    var shareCardStr = window.JotChat.Protocol.buildContactCard(contact);
    var qrBox = document.getElementById('ccQrContainer');
    qrBox.innerHTML = '';
    if (typeof window.renderQrSvg === 'function') {
      var svg = window.renderQrSvg(shareCardStr);
      qrBox.innerHTML = svg || '<div style="color:#333; font-size:12px; text-align:center;">Визитка слишком длинная для QR — используйте кнопки ниже</div>';
    }

    document.getElementById('saveContactAliasBtn').onclick = async function() {
      var newAlias = document.getElementById('contactAliasInput').value.trim();
      if (!newAlias) return alert('Введите отображаемое имя');

      contact.name = newAlias;
      await saveContactDirect(contact);

      var chats = await DB.getAllChats();
      var chat = chats.find(function(c) { return c.chatId === contact.addr; });
      if (chat) {
        chat.title = newAlias;
        await DB.saveChat(chat);
      }

      document.getElementById('headerTitle').textContent = newAlias;
      setAvatarContent(document.getElementById('headerAvatar'), newAlias, contact.avatarUrl || '');
      setAvatarContent(document.getElementById('ccAvatarPreview'), newAlias, contact.avatarUrl || '');
      await renderChatList(document.getElementById('chatSearchInput').value);
      setStatus('Имя контакта обновлено: ' + newAlias);
    };

    document.getElementById('copyContactShareBtn').onclick = async function() {
      await navigator.clipboard.writeText(shareCardStr);
      setStatus('Визитка контакта ' + contact.name + ' скопирована');
    };

    document.getElementById('insertContactToChatBtn').onclick = function() {
      document.getElementById('contactCardModal').classList.remove('open');
      var input = document.getElementById('messageInput');
      input.value = (input.value ? input.value + '\n' : '') + shareCardStr;
      autoResizeComposer();
      input.focus();
    };

    pushNavState('modal');
    document.getElementById('contactCardModal').classList.add('open');
  }


  
  async function showMyQrModal() {
    var profile = await window.JotChat.DB.getProfile();
    if (!profile) return openProfileModal();

    var cardStr = window.JotChat.Protocol.buildContactCard(profile);
    var parsedPreview = window.JotChat.Protocol.parseContactCard(cardStr);
    document.getElementById('myCardAddrText').textContent =
      profile.addr + ' (' + parsedPreview.hub.inboxPath + ')';

    var box = document.getElementById('myQrContainer');
    box.innerHTML = '';

    if (typeof window.renderQrSvg === 'function') {
      var svg = window.renderQrSvg(cardStr);
      box.innerHTML = svg || '<div style="color:#333; font-size:12px; text-align:center;">Визитка слишком длинная для QR — используйте кнопку копирования ниже</div>';
    }

    document.getElementById('copyMyCardBtn').onclick = async function() {
      await navigator.clipboard.writeText(cardStr);
      setStatus('Визитка скопирована (' + parsedPreview.hub.inboxPath + ')');
    };

    pushNavState('modal');
    document.getElementById('myQrModal').classList.add('open');
  }


  
function stopQrCamera() {
if (qrMediaStream) {
qrMediaStream.getTracks().forEach(function(t) { t.stop(); });
qrMediaStream = null;
}
var vid = document.getElementById('qrVideo');
if (vid) { vid.srcObject = null; vid.style.display = 'none'; }
}
async function openAddContactModal() {
document.getElementById('contactCardInput').value = '';
var hubList = document.getElementById('hubUsersList');
if (hubList) {
hubList.style.display = 'none';
hubList.innerHTML = '';
}
pushNavState('modal');
document.getElementById('addContactModal').classList.add('open');
if ('BarcodeDetector' in window && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
try {
var detector = new BarcodeDetector({ formats: ['qr_code'] });
qrMediaStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
var vid = document.getElementById('qrVideo');
vid.srcObject = qrMediaStream;
vid.style.display = 'block';
await vid.play();
var scanTick = async function() {
if (!qrMediaStream) return;
try {
var codes = await detector.detect(vid);
if (codes && codes.length > 0 && codes[0].rawValue) {
document.getElementById('contactCardInput').value = codes[0].rawValue;
await saveNewContact();
return;
}
} catch (e) {}
requestAnimationFrame(scanTick);
};
requestAnimationFrame(scanTick);
} catch (e) {}
}
}

  
  async function saveNewContact() {
    var raw = document.getElementById('contactCardInput').value;
    try {
      var parsed = window.JotChat.Protocol.parseContactCard(raw);
      var savedContact = await window.JotChat.DB.saveContact(parsed);
      var targetAddr = (savedContact && savedContact.addr) ? savedContact.addr : parsed.addr;

      // Если новый адрес отличается от первого сохранённого — удаляем пустой дубль чата, если он был
      if (parsed.addr !== targetAddr) {
        await window.JotChat.DB.deleteChatAndHistory(parsed.addr);
      }

      stopQrCamera();
      document.getElementById('addContactModal').classList.remove('open');
      await renderChatList();
      await openChat(targetAddr);
      setStatus('Контакт объединён: ' + (savedContact.name || targetAddr));
    } catch (e) {
      alert(e.message || 'Не удалось прочитать визитку');
    }
  }



  // 7. Запуск цикла фоновой синхронизации
 
  function startSyncLoop() {
    window.JotChat.Sync.startPolling(async function(event, data) {
      if (
        event === 'message_sent' ||
        event === 'message_delivered' ||
        event === 'message_error' ||
        event === 'messages_read' ||
        event === 'avatar_updated' ||
        event === 'message_edited' ||
        event === 'reaction_updated'
      ) {
        await renderMessages(currentChatId);
        await renderChatList(document.getElementById('chatSearchInput').value);
        if (event === 'avatar_updated' && currentChatId && currentChatId === data) {
          await openChat(currentChatId);
        }
      } else if (event === 'inbox_updated') {
        setStatus('Обновлено в ' + formatTime(Date.now()));
        if (data && data.hasNewIncoming) {
          playIncomingSound();
        }
        await renderChatList(document.getElementById('chatSearchInput').value);
        if (currentChatId) await renderMessages(currentChatId);
      }
    });
    setStatus('Онлайн • E2EE активно');
  }



  // --- Запись голосовых сообщений (MediaRecorder + живая волновая форма) ---
  var voiceRecorder = null;
  var voiceStream = null;
  var voiceChunks = [];
  var voiceTimerInterval = null;
  var voiceWaveAnimId = null;
  var voiceAudioCtx = null;
  var voiceStartTime = 0;

  function stopVoiceResources() {
    if (voiceTimerInterval) { clearInterval(voiceTimerInterval); voiceTimerInterval = null; }
    if (voiceWaveAnimId) { cancelAnimationFrame(voiceWaveAnimId); voiceWaveAnimId = null; }
    if (voiceAudioCtx) { voiceAudioCtx.close().catch(function() {}); voiceAudioCtx = null; }
    if (voiceStream) {
      voiceStream.getTracks().forEach(function(t) { t.stop(); });
      voiceStream = null;
    }
    var bar = document.getElementById('voiceRecordBar');
    var input = document.getElementById('messageInput');
    var recBtn = document.getElementById('recordVoiceBtn');
    var sendBtn = document.getElementById('sendMsgBtn');
    if (bar) bar.classList.remove('active');
    if (input) input.style.display = '';
    if (recBtn) recBtn.style.display = '';
    if (sendBtn) sendBtn.style.display = '';
  }

  async function startVoiceRecording() {
    if (!currentChatId) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      alert('Ваш браузер не поддерживает запись голосовых сообщений');
      return;
    }

    try {
      voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      var mimeType = '';
      if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) {
        mimeType = 'audio/webm;codecs=opus';
      } else if (MediaRecorder.isTypeSupported('audio/webm')) {
        mimeType = 'audio/webm';
      } else if (MediaRecorder.isTypeSupported('audio/mp4')) {
        mimeType = 'audio/mp4';
      }

      voiceChunks = [];
      voiceRecorder = mimeType ? new MediaRecorder(voiceStream, { mimeType: mimeType, audioBitsPerSecond: 24000 }) : new MediaRecorder(voiceStream);

      voiceRecorder.ondataavailable = function(e) {
        if (e.data && e.data.size > 0) voiceChunks.push(e.data);
      };

      // Переключаем UI строки ввода на панель записи
      document.getElementById('messageInput').style.display = 'none';
      document.getElementById('recordVoiceBtn').style.display = 'none';
      document.getElementById('sendMsgBtn').style.display = 'none';
      document.getElementById('voiceRecordBar').classList.add('active');

      voiceStartTime = Date.now();
      var timerEl = document.getElementById('voiceRecTimer');
      timerEl.textContent = '00:00';
      voiceTimerInterval = setInterval(function() {
        var sec = Math.floor((Date.now() - voiceStartTime) / 1000);
        timerEl.textContent = ('0' + Math.floor(sec / 60)).slice(-2) + ':' + ('0' + (sec % 60)).slice(-2);
        if (sec >= 120) finishAndSendVoice(); // Максимум 2 минуты
      }, 300);

      // Живая волновая форма на canvas
      var AudioContextCls = window.AudioContext || window.webkitAudioContext;
      if (AudioContextCls) {
        voiceAudioCtx = new AudioContextCls();
        var srcNode = voiceAudioCtx.createMediaStreamSource(voiceStream);
        var analyser = voiceAudioCtx.createAnalyser();
        analyser.fftSize = 64;
        srcNode.connect(analyser);
        var dataArr = new Uint8Array(analyser.frequencyBinCount);
        var canvas = document.getElementById('voiceWaveCanvas');
        var ctx = canvas.getContext('2d');

        var drawWave = function() {
          if (!voiceAudioCtx) return;
          analyser.getByteFrequencyData(dataArr);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = '#3390ec';
          var bars = 24;
          var barW = Math.floor(canvas.width / bars) - 2;
          for (var i = 0; i < bars; i++) {
            var val = dataArr[i % dataArr.length] || 0;
            var h = Math.max(3, Math.round((val / 255) * canvas.height));
            var y = Math.floor((canvas.height - h) / 2);
            ctx.fillRect(i * (barW + 2), y, barW, h);
          }
          voiceWaveAnimId = requestAnimationFrame(drawWave);
        };
        drawWave();
      }

      voiceRecorder.start(250);
    } catch (e) {
      stopVoiceResources();
      alert('Нет доступа к микрофону: ' + (e.message || e));
    }
  }

  function cancelVoiceRecording() {
    if (voiceRecorder && voiceRecorder.state !== 'inactive') {
      voiceRecorder.onstop = null;
      voiceRecorder.stop();
    }
    voiceChunks = [];
    stopVoiceResources();
  }

  function finishAndSendVoice() {
    if (!voiceRecorder || voiceRecorder.state === 'inactive') return;
    var targetChat = currentChatId;
    var totalSec = Math.max(1, Math.round((Date.now() - voiceStartTime) / 1000));
    var durFormatted = ('0' + Math.floor(totalSec / 60)).slice(-2) + ':' + ('0' + (totalSec % 60)).slice(-2);
    var recMime = voiceRecorder.mimeType || 'audio/webm';

    voiceRecorder.onstop = async function() {
      var blob = new Blob(voiceChunks, { type: recMime });
      voiceChunks = [];
      stopVoiceResources();
      if (!targetChat || blob.size < 100) return;

      try {
        var ext = recMime.indexOf('mp4') !== -1 ? 'm4a' : 'webm';
        var reader = new FileReader();
        reader.onload = async function(ev) {
          var base64 = ev.target.result.split(',')[1];
          var buf = await blob.arrayBuffer();
          var hashBuf = await crypto.subtle.digest('SHA-256', buf);
          var hashHex = Array.from(new Uint8Array(hashBuf)).map(function(b) {
            return ('0' + b.toString(16)).slice(-2);
          }).join('');

          await window.JotChat.Sync.sendMessage(targetChat, {
            type: 'voice',
            text: '',
            attachments: [{
              type: recMime,
              hash: hashHex,
              name: 'voice_' + Date.now() + '.' + ext,
              size: blob.size,
              duration: durFormatted,
              dataBase64: base64
            }]
          });
        };
        reader.readAsDataURL(blob);
      } catch (err) {
        setStatus('Ошибка отправки голосового: ' + (err.message || err));
      }
    };

    voiceRecorder.stop();
  }

  
  
// 8. Привязка событий DOM при загрузке
document.addEventListener('DOMContentLoaded', async function() {
await window.JotChat.DB.initDB();


    await applySavedWallpaper();

    document.querySelectorAll('.wp-swatch').forEach(function(sw) {
      sw.onclick = async function() {
        var mode = sw.getAttribute('data-wp');
        localStorage.setItem('jotchat_wallpaper', mode);
        await applySavedWallpaper();
      };
    });

    var pickWpBtn = document.getElementById('pickWallpaperBtn');
    if (pickWpBtn) {
      pickWpBtn.onclick = function() {
        document.getElementById('wallpaperFileInput').click();
      };
    }

    var wpFileInput = document.getElementById('wallpaperFileInput');
    if (wpFileInput) {
      wpFileInput.onchange = async function(e) {
        var file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        setStatus('Обработка обоев...');
        var dataUrl = await compressWallpaperToWebP(file);
        await window.JotChat.DB.saveMedia({
          hash: 'chat_wallpaper_custom',
          mimeType: 'image/webp',
          name: 'wallpaper.webp',
          dataUrl: dataUrl
        });
        localStorage.setItem('jotchat_wallpaper', 'custom');
        await applySavedWallpaper();
        setStatus('Обои чата установлены');
      };
    }


    // Голосовые сообщения
    var recordVoiceBtn = document.getElementById('recordVoiceBtn');
    if (recordVoiceBtn) recordVoiceBtn.onclick = startVoiceRecording;
    var cancelVoiceBtn = document.getElementById('cancelVoiceBtn');
    if (cancelVoiceBtn) cancelVoiceBtn.onclick = cancelVoiceRecording;
    var sendVoiceBtn = document.getElementById('sendVoiceBtn');
    if (sendVoiceBtn) sendVoiceBtn.onclick = finishAndSendVoice;

    // Быстрые эмодзи-реакции в контекстном меню
    document.querySelectorAll('.ctx-react-btn').forEach(function(btn) {
      btn.onclick = async function(e) {
        e.stopPropagation();
        var emoji = btn.getAttribute('data-emoji');
        var target = contextTargetMsg;
        closeMsgContextMenu();
        if (target && currentChatId && emoji) {
          await window.JotChat.Sync.toggleReaction(currentChatId, target.id, emoji);
        }
      };
    });

  
  
// Клик по шапке чата открывает карточку контакта
var headerInfoEl = document.querySelector('.chat-header-info');
if (headerInfoEl) headerInfoEl.onclick = openContactCardModal;
var headerAvatarEl = document.getElementById('headerAvatar');
if (headerAvatarEl) {
headerAvatarEl.style.cursor = 'pointer';
headerAvatarEl.onclick = openContactCardModal;
}
var closeContactCardBtn = document.getElementById('closeContactCardBtn');
if (closeContactCardBtn) {
closeContactCardBtn.onclick = function() {
document.getElementById('contactCardModal').classList.remove('open');
};
}
// Выбор и удаление фото собственного профиля
var pickMyAvBtn = document.getElementById('pickMyAvatarBtn');
if (pickMyAvBtn) {
pickMyAvBtn.onclick = function() {
document.getElementById('myAvatarInput').click();
};
}
var myAvInput = document.getElementById('myAvatarInput');
if (myAvInput) {
myAvInput.onchange = async function(e) {
var file = e.target.files[0];
e.target.value = '';
if (!file) return;
var profile = await window.JotChat.DB.getProfile();
if (!profile) return alert('Сначала сохраните профиль');
var dataUrl = await compressAvatarToWebP(file, 128);
profile.avatarUrl = dataUrl;
await window.JotChat.DB.saveProfile(profile);
  window.JotChat.Sync.broadcastAvatarUpdate(dataUrl);

setAvatarContent(document.getElementById('myAvatarPreview'), profile.name, dataUrl);
document.getElementById('clearMyAvatarBtn').style.display = 'inline-flex';
if (currentChatId === profile.addr) {
setAvatarContent(document.getElementById('headerAvatar'), 'Избранное', dataUrl);
}
await renderChatList(document.getElementById('chatSearchInput').value);
setStatus('Фото профиля обновлено');
};
}
var clearMyAvBtn = document.getElementById('clearMyAvatarBtn');
if (clearMyAvBtn) {
clearMyAvBtn.onclick = async function() {
var profile = await window.JotChat.DB.getProfile();
if (!profile) return;
delete profile.avatarUrl;
await window.JotChat.DB.saveProfile(profile);
  window.JotChat.Sync.broadcastAvatarUpdate('');

setAvatarContent(document.getElementById('myAvatarPreview'), profile.name, '');
clearMyAvBtn.style.display = 'none';
if (currentChatId === profile.addr) {
setAvatarContent(document.getElementById('headerAvatar'), 'Избранное', '');
}
await renderChatList(document.getElementById('chatSearchInput').value);
setStatus('Фото профиля удалено');
};
}
// Удаление диалога и его локальной истории
var deleteChatBtn = document.getElementById('deleteChatBtn');
if (deleteChatBtn) {
deleteChatBtn.onclick = async function() {
if (!currentChatId) return;
var title = document.getElementById('headerTitle').textContent || currentChatId;
if (!confirm('Удалить диалог «' + title + '» (' + currentChatId + ') и его локальную историю?')) {
return;
}
var targetId = currentChatId;
await window.JotChat.DB.deleteChatAndHistory(targetId);
closeActiveChatUI();
setStatus('Диалог удалён');
};
}
// Контекстное меню сообщений
document.addEventListener('click', function(e) {
if (!e.target.closest('#msgContextMenu')) closeMsgContextMenu();
});

  
    document.getElementById('cancelReplyBtn').onclick = function() {
      if (activeEditMsg) {
        document.getElementById('messageInput').value = '';
        autoResizeComposer();
        setEditTarget(null);
      } else {
        setReplyTarget(null);
      }
    };


  
document.getElementById('unpinMsgBtn').onclick = async function(e) {
e.stopPropagation();
if (!currentChatId) return;
var chats = await window.JotChat.DB.getAllChats();
var chat = chats.find(function(c) { return c.chatId === currentChatId; });
if (chat) {
delete chat.pinnedMsgId;
await window.JotChat.DB.saveChat(chat);
await updatePinnedBanner(currentChatId);
}
};
  
document.getElementById('ctxReplyBtn').onclick = function() {
if (contextTargetMsg) setReplyTarget(contextTargetMsg);
closeMsgContextMenu();
};

    var ctxEditBtn = document.getElementById('ctxEditBtn');
    if (ctxEditBtn) {
      ctxEditBtn.onclick = function() {
        if (contextTargetMsg) setEditTarget(contextTargetMsg);
        closeMsgContextMenu();
      };
    }


  

    var ctxForwardBtn = document.getElementById('ctxForwardBtn');
    if (ctxForwardBtn) {
      ctxForwardBtn.onclick = function() {
        var msgCopy = contextTargetMsg;
        closeMsgContextMenu();
        if (msgCopy) openForwardModal(msgCopy);
      };
    }

    var closeForwardBtn = document.getElementById('closeForwardModalBtn');
    if (closeForwardBtn) {
      closeForwardBtn.onclick = function() {
        document.getElementById('forwardModal').classList.remove('open');
      };
    }

  
document.getElementById('ctxCopyBtn').onclick = async function() {
if (contextTargetMsg && contextTargetMsg.text) {
await navigator.clipboard.writeText(contextTargetMsg.text);
setStatus('Текст скопирован');
}
closeMsgContextMenu();
};
document.getElementById('ctxPinBtn').onclick = async function() {
if (contextTargetMsg && currentChatId) {
var chats = await window.JotChat.DB.getAllChats();
var chat = chats.find(function(c) { return c.chatId === currentChatId; }) || {
chatId: currentChatId,
title: document.getElementById('headerTitle').textContent
};
var list = getChatPinnedIds(chat).slice();
var idx = list.indexOf(contextTargetMsg.id);
if (idx === -1) {
list.push(contextTargetMsg.id);
pinnedCycleIndex = list.length - 1;
setStatus('Сообщение закреплено (' + list.length + ')');
} else {
list.splice(idx, 1);
setStatus('Сообщение откреплено');
}
chat.pinnedMsgIds = list;
delete chat.pinnedMsgId;
await window.JotChat.DB.saveChat(chat);
await updatePinnedBanner(currentChatId);
}
closeMsgContextMenu();
};
document.getElementById('ctxDeleteBtn').onclick = async function() {
if (contextTargetMsg && currentChatId) {
var idToDelete = contextTargetMsg.id;
closeMsgContextMenu();
await window.JotChat.DB.deleteMessage(idToDelete);
await renderMessages(currentChatId);
} else {
closeMsgContextMenu();
}
};
// Резервный хаб (Multi-Hub)
var bindExtraBtn = document.getElementById('bindExtraHubBtn');
if (bindExtraBtn) {
bindExtraBtn.onclick = async function() {
var profile = await window.JotChat.DB.getProfile();
if (!profile) return alert('Сначала сохраните основной профиль');
try {
var newExtra = readHubFromForm();
profile.extraHubs = [newExtra];
await window.JotChat.DB.saveProfile(profile);
updateExtraHubBadge(profile);
setStatus('Резервный хаб подключён: ' + newExtra.provider);
} catch (e) {
alert(e.message);
}
};
}
var clearExtraBtn = document.getElementById('clearExtraHubBtn');
if (clearExtraBtn) {
clearExtraBtn.onclick = async function() {
var profile = await window.JotChat.DB.getProfile();
if (!profile) return;
profile.extraHubs = [];
await window.JotChat.DB.saveProfile(profile);
updateExtraHubBadge(profile);
setStatus('Резервный хаб отключён');
};
}
// Авторост поля ввода и полноэкранный режим
var msgInput = document.getElementById('messageInput');
if (msgInput) {
msgInput.addEventListener('input', autoResizeComposer);
}
var expandBtn = document.getElementById('expandComposerBtn');
if (expandBtn) {
expandBtn.onclick = function() { setComposerFullscreen(true); };
}
var collapseBtn = document.getElementById('collapseComposerBtn');
if (collapseBtn) {
collapseBtn.onclick = function() {
if (history.state && history.state.view === 'composer_full') {
history.back();
} else {
setComposerFullscreen(false);
}
};
}
// Кнопка и системный жест «Назад»
document.getElementById('mobileBackBtn').onclick = function() {
if (history.state && history.state.view === 'chat') {
history.back();
} else {
closeActiveChatUI();
}
};
window.addEventListener('popstate', function() {
var openModals = document.querySelectorAll('.modal-backdrop.open');
if (openModals.length > 0) {
openModals.forEach(function(m) { m.classList.remove('open'); });
stopQrCamera();
return;
}
var ctxMenu = document.getElementById('msgContextMenu');
if (ctxMenu && ctxMenu.classList.contains('open')) {
closeMsgContextMenu();
return;
}
var composer = document.getElementById('composerBox');
if (composer && composer.classList.contains('fullscreen')) {
setComposerFullscreen(false);
return;
}
if (currentChatId) {
closeActiveChatUI();
}
});
// Фиксация интерфейса над экранной клавиатурой
if (window.visualViewport) {
var syncViewportHeight = function() {
var shell = document.getElementById('appShell');
if (shell) {
shell.style.height = window.visualViewport.height + 'px';
}
window.scrollTo(0, 0);
var msgBox = document.getElementById('messagesContainer');
if (msgBox) {
msgBox.scrollTop = msgBox.scrollHeight;
}
};
window.visualViewport.addEventListener('resize', syncViewportHeight);
window.visualViewport.addEventListener('scroll', syncViewportHeight);
syncViewportHeight();
}
// Тема и звук
function applySavedTheme() {
var savedTheme = localStorage.getItem('jotchat_theme') || 'dark';
var isDark = savedTheme === 'dark';
document.body.classList.toggle('dark', isDark);
var metaTheme = document.getElementById('metaThemeColor');
if (metaTheme) metaTheme.setAttribute('content', isDark ? '#17212b' : '#ffffff');
}
applySavedTheme();
document.getElementById('themeToggleBtn').onclick = function() {
var isNowDark = !document.body.classList.contains('dark');
localStorage.setItem('jotchat_theme', isNowDark ? 'dark' : 'light');
applySavedTheme();
};
updateSoundButtonUI();
var soundToggleBtn = document.getElementById('soundToggleBtn');
if (soundToggleBtn) {
soundToggleBtn.onclick = function() {
initNotificationAudio();
isSoundEnabled = !isSoundEnabled;
localStorage.setItem('jotchat_sound', isSoundEnabled ? '1' : '0');
updateSoundButtonUI();
setStatus(isSoundEnabled ? 'Звук уведомлений включён' : 'Звук уведомлений выключен');
};
}
// Проверка обновлений PWA
var checkUpdateBtn = document.getElementById('checkUpdateBtn');
if (checkUpdateBtn) {
checkUpdateBtn.onclick = async function() {
var reg = window.swRegistration;
if (!reg) {
alert('Service Worker не активен (проверьте запуск по HTTPS)');
return;
}
checkUpdateBtn.disabled = true;
checkUpdateBtn.textContent = 'Проверка...';
try {
await reg.update();
if (reg.installing) {
await new Promise(function(resolve) {
var worker = reg.installing;
worker.addEventListener('statechange', function() {
if (worker.state === 'installed' || worker.state === 'redundant') resolve();
});
});
}
if (reg.waiting) {
document.getElementById('profileModal').classList.remove('open');
setStatus('Найдено обновление — нажмите «Обновить»');
} else {
alert('У вас установлена актуальная версия JotChat');
}
} catch (e) {
alert('Ошибка проверки обновлений: ' + (e.message || e));
} finally {
checkUpdateBtn.disabled = false;
checkUpdateBtn.textContent = 'Проверить обновления';
}
};
}
// Автоперехват возврата от Dropbox OAuth
var urlParams = new URLSearchParams(window.location.search);
var oauthCode = urlParams.get('code');
var pkceVerifier = sessionStorage.getItem('dbx_pkce_verifier');
var savedAppKey = sessionStorage.getItem('dbx_temp_app_key');
if (oauthCode && pkceVerifier && savedAppKey) {
sessionStorage.removeItem('dbx_pkce_verifier');
sessionStorage.removeItem('dbx_temp_app_key');
history.replaceState(null, '', window.location.pathname);
try {
var dbxTokenUrl = ['https', '://', 'api.', 'dropboxapi.com', '/oauth2/token'].join('');
var tokenRes = await fetch(dbxTokenUrl, {
method: 'POST',
headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
body: new URLSearchParams({
code: oauthCode,
grant_type: 'authorization_code',
client_id: savedAppKey,
code_verifier: pkceVerifier,
redirect_uri: window.location.origin + window.location.pathname
})
});
var tokenData = await tokenRes.json();
if (tokenData.refresh_token) {
await openProfileModal();
document.getElementById('hubProvider').value = 'dropbox';
toggleHubFields('dropbox');
document.getElementById('dbxHubAppKey').value = savedAppKey;
document.getElementById('dbxHubRefresh').value = tokenData.refresh_token;
setStatus('Dropbox подключён — нажмите «Сохранить»');
} else {
alert('Dropbox не вернул refresh_token: ' + (tokenData.error_description || JSON.stringify(tokenData)));
}
} catch (e) {
alert('Ошибка авторизации Dropbox: ' + e.message);
}
}
// Кнопка «Подключить Dropbox (OAuth)»
var dbxOAuthBtn = document.getElementById('dbxOAuthBtn');
if (dbxOAuthBtn) {
dbxOAuthBtn.onclick = async function() {
var appKey = document.getElementById('dbxHubAppKey').value.trim();
if (!appKey) return alert('Сначала введите App key из Dropbox App Console');
var array = new Uint8Array(32);
crypto.getRandomValues(array);
  var verifier = btoa(String.fromCharCode.apply(null, array))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');


sessionStorage.setItem('dbx_pkce_verifier', verifier);
sessionStorage.setItem('dbx_temp_app_key', appKey);
var digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
var challenge = btoa(String.fromCharCode.apply(null, new Uint8Array(digest)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

var cleanPath = window.location.pathname.replace(/index\.html$/, '');

var redirectUri = encodeURIComponent(window.location.origin + cleanPath);
var dbxAuthUrl = ['https', '://', 'www.', 'dropbox.com', '/oauth2/authorize?client_id='].join('');
window.location.href = dbxAuthUrl + encodeURIComponent(appKey) +
'&response_type=code&token_access_type=offline' +
'&code_challenge=' + encodeURIComponent(challenge) +
'&code_challenge_method=S256&redirect_uri=' + redirectUri;
};
}
// Кнопка «Подключить Яндекс Диск (OAuth)»
var ydOAuthBtn = document.getElementById('ydOAuthBtn');
if (ydOAuthBtn) {
ydOAuthBtn.onclick = function() {
var cidEl = document.getElementById('ydHubClientId');
var cid = cidEl ? cidEl.value.trim() : '';
if (!cid) return alert('Сначала введите ClientID приложения из oauth.yandex.ru');
var ydAuthUrl = ['https', '://', 'oauth.', 'yandex.ru', '/authorize?response_type=token&client_id='].join('');
window.open(ydAuthUrl + encodeURIComponent(cid), '_blank');
};
}
document.getElementById('hubProvider').onchange = function(e) { toggleHubFields(e.target.value); };
document.getElementById('openProfileBtn').onclick = openProfileModal;
document.getElementById('closeProfileBtn').onclick = function() {
document.getElementById('profileModal').classList.remove('open');
};
document.getElementById('saveProfileBtn').onclick = saveProfileSettings;
document.getElementById('myQrBtn').onclick = showMyQrModal;
document.getElementById('closeMyQrBtn').onclick = function() {
document.getElementById('myQrModal').classList.remove('open');
};
document.getElementById('addContactBtn').onclick = openAddContactModal;
document.getElementById('emptyAddContactBtn').onclick = openAddContactModal;
document.getElementById('closeAddContactBtn').onclick = function() {
stopQrCamera();
document.getElementById('addContactModal').classList.remove('open');
};
document.getElementById('saveContactBtn').onclick = saveNewContact;
document.getElementById('loadHubUsersBtn').onclick = renderHubDirectory;
var closeLightboxBtn = document.getElementById('closeLightboxBtn');
if (closeLightboxBtn) {
closeLightboxBtn.onclick = function() {
document.getElementById('lightboxModal').classList.remove('open');
};
}
var lightboxModal = document.getElementById('lightboxModal');
if (lightboxModal) {
lightboxModal.onclick = function(e) {
if (e.target.id === 'lightboxModal') {
document.getElementById('lightboxModal').classList.remove('open');
}
};
}
var copyLightboxBtn = document.getElementById('copyLightboxBtn');
if (copyLightboxBtn) {
copyLightboxBtn.onclick = async function() {
var src = document.getElementById('lightboxImg').src;
if (typeof copyImageToClipboard === 'function' && await copyImageToClipboard(src)) {
setStatus('Фото скопировано в буфер обмена');
} else {
alert('Не удалось скопировать изображение');
}
};
}
document.getElementById('sendMsgBtn').onclick = handleSendText;
document.getElementById('messageInput').onkeydown = function(e) {
if (e.key === 'Enter' && !e.shiftKey) {
e.preventDefault();
handleSendText();
}
};
    // Кнопка «Фото / Видео» (открывает галерею)
    var attachMediaBtn = document.getElementById('attachMediaBtn');
    var attachMediaInput = document.getElementById('attachMediaInput');
    if (attachMediaBtn && attachMediaInput) {
      attachMediaBtn.onclick = function() {
        attachMediaInput.click();
      };
      attachMediaInput.onchange = async function(e) {
        if (e.target.files && e.target.files.length > 0) {
          await handleFilesSelected(e.target.files);
        }
        e.target.value = '';
      };
    }

    // Кнопка «Файл» (открывает системный проводник без дублей и диктофона)
    var attachFileBtn = document.getElementById('attachFileBtn');
    var attachFileInput = document.getElementById('attachFileInput');
    if (attachFileBtn && attachFileInput) {
      attachFileBtn.onclick = function() {
        attachFileInput.click();
      };
      attachFileInput.onchange = async function(e) {
        if (e.target.files && e.target.files.length > 0) {
          await handleFilesSelected(e.target.files);
        }
        e.target.value = '';
      };
    }


document.getElementById('chatSearchInput').oninput = function(e) {
renderChatList(e.target.value);
};
document.getElementById('forceSyncBtn').onclick = function() {
setStatus('Проверка входящих...');
window.JotChat.Sync.pollInbox();
};
document.getElementById('exportSecretBtn').onclick = async function() {
var profile = await window.JotChat.DB.getProfile();
if (!profile) return;
var secretStr = window.JotChat.Protocol.exportSecretIdentity(profile);
await navigator.clipboard.writeText(secretStr);
alert('Секретный ключ профиля скопирован! Передайте его на ваше второе устройство (не показывайте посторонним).');
};
document.getElementById('importSecretBtn').onclick = function() {
document.getElementById('importSecretTextarea').value = '';
pushNavState('modal');
document.getElementById('importSecretModal').classList.add('open');
};
document.getElementById('cancelImportSecretBtn').onclick = function() {
document.getElementById('importSecretModal').classList.remove('open');
};
document.getElementById('confirmImportSecretBtn').onclick = async function() {
var raw = document.getElementById('importSecretTextarea').value;
if (!raw.trim()) return alert('Вставьте строку ключа JOTCHAT_SECRET:...');
try {
await window.JotChat.Protocol.importSecretIdentity(raw);
document.getElementById('importSecretModal').classList.remove('open');
document.getElementById('profileModal').classList.remove('open');
await renderChatList();
startSyncLoop();
setStatus('Профиль восстановлен');
} catch (e) {
alert(e.message);
}
};
var profile = await window.JotChat.DB.getProfile();
if (!profile) {
setStatus('Требуется настройка профиля');
openProfileModal();
} else {
await renderChatList();
startSyncLoop();
}
});
})();

