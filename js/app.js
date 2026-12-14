// js/app.js — Главный контроллер интерфейса JotChat PWA
(function() {
  var currentChatId = null;
  var qrMediaStream = null;

  function setStatus(text) {
    var el = document.getElementById('statusText');
    if (el) el.textContent = text;
  }

  function formatTime(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  // 1. Рендер левого списка диалогов и контактов
  async function renderChatList(filterQuery) {
    var DB = window.JotChat.DB;
    var listEl = document.getElementById('chatList');
    if (!listEl) return;

    var q = (filterQuery || '').trim().toLowerCase();
    var chats = await DB.getAllChats();
    var contacts = await DB.getAllContacts();
    var profile = await DB.getProfile();

    // Объединяем существующие чаты и контакты без сообщений
    var map = {};
    chats.forEach(function(c) { map[c.chatId] = c; });
    contacts.forEach(function(cnt) {
      if (!map[cnt.addr]) {
        map[cnt.addr] = {
          chatId: cnt.addr,
          title: cnt.name,
          lastMessage: 'Нет сообщений',
          lastAt: cnt.addedAt || 0,
          unreadCount: 0
        };
      }
    });

    // Добавляем чат "Избранное" (заметки самому себе)
    if (profile && !map[profile.addr]) {
      map[profile.addr] = {
        chatId: profile.addr,
        title: 'Избранное (Saved Messages)',
        lastMessage: 'Личное облачное хранилище',
        lastAt: profile.createdAt || 0,
        unreadCount: 0
      };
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

    listEl.innerHTML = items.map(function(item) {
      var isActive = (item.chatId === currentChatId);
      var letter = (item.title || item.chatId || '?').charAt(0);
      var badge = item.unreadCount > 0
        ? '<span class="unread-badge">' + item.unreadCount + '</span>'
        : '';

      return (
        '<div class="chat-item ' + (isActive ? 'active' : '') + '" data-chat-id="' + escapeHtml(item.chatId) + '">' +
          '<div class="avatar">' + escapeHtml(letter) + '</div>' +
          '<div class="chat-meta">' +
            '<div class="chat-top">' +
              '<span class="chat-title">' + escapeHtml(item.title || item.chatId) + '</span>' +
              '<span class="chat-time">' + (item.lastAt ? formatTime(item.lastAt) : '') + '</span>' +
            '</div>' +
            '<div class="chat-bottom">' +
              '<span class="chat-preview">' + escapeHtml(item.lastMessage || '') + '</span>' +
              badge +
            '</div>' +
          '</div>' +
        '</div>'
      );
    }).join('');

    listEl.querySelectorAll('.chat-item').forEach(function(el) {
      el.onclick = function() {
        openChat(el.getAttribute('data-chat-id'));
      };
    });
  }

  // 2. Открытие диалога и рендер истории сообщений
  async function openChat(chatId) {
    var DB = window.JotChat.DB;
    currentChatId = chatId;
    await window.JotChat.Sync.setActiveChat(chatId);

    document.getElementById('appShell').classList.add('chat-open');
    document.getElementById('emptyChatState').style.display = 'none';
    document.getElementById('activeChatBox').style.display = 'flex';

    var profile = await DB.getProfile();
    var contacts = await DB.getAllContacts();
    var contact = contacts.find(function(c) { return c.addr === chatId; });
    var title = (profile && chatId === profile.addr)
      ? 'Избранное'
      : (contact ? contact.name : chatId.split('@')[0]);

    document.getElementById('headerTitle').textContent = title;
    document.getElementById('headerSub').textContent = chatId + ' • E2EE';
    document.getElementById('headerAvatar').textContent = title.charAt(0);

    await renderChatList(document.getElementById('chatSearchInput').value);
    await renderMessages(chatId);
  }

 
async function renderMessages(chatId) {
  if (!chatId || chatId !== currentChatId) return;
  var DB = window.JotChat.DB;
  var profile = await DB.getProfile();
  var msgs = await DB.getMessagesByChat(chatId);
  var container = document.getElementById('messagesContainer');
  container.innerHTML = '';

  for (var i = 0; i < msgs.length; i++) {
    var m = msgs[i];
    var isOut = profile && (m.from === profile.addr || m.isSelfCopy);

    var row = document.createElement('div');
    row.className = 'msg-row ' + (isOut ? 'out' : 'in');

    var bubble = document.createElement('div');
    bubble.className = 'msg-bubble';

    // Рендер вложений (WebP-картинки из таблицы media) с открытием в лайтбоксе по клику
    if (Array.isArray(m.attachments)) {
      for (var a = 0; a < m.attachments.length; a++) {
        var att = m.attachments[a];
        var mediaRec = att.hash ? await DB.getMedia(att.hash) : null;
        var src = (mediaRec && mediaRec.dataUrl) || (att.dataBase64 ? 'data:image/webp;base64,' + att.dataBase64 : '');
        if (src) {
          (function(imgSrc) {
            var img = document.createElement('img');
            img.className = 'msg-img';
            img.src = imgSrc;
            img.onclick = function() {
              document.getElementById('lightboxImg').src = imgSrc;
              document.getElementById('lightboxModal').classList.add('open');
            };
            bubble.appendChild(img);
          })(src);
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

    var footer = document.createElement('div');
    footer.className = 'msg-footer';
    var statusIcon = '';
    if (isOut) {
      statusIcon = m.status === 'sending' ? '⏳' : (m.status === 'error' ? '⚠️' : '✓');
    } else if (m.verified) {
      statusIcon = '🔒';
    }
    footer.textContent = formatTime(m.sentAt) + ' ' + statusIcon;
    bubble.appendChild(footer);

    row.appendChild(bubble);
    container.appendChild(row);
  }

  container.scrollTop = container.scrollHeight;
}

  

  // 3. Отправка текста или сжатого WebP-фото
  async function handleSendText() {
    var input = document.getElementById('messageInput');
    var text = input.value.trim();
    if (!text || !currentChatId) return;

    input.value = '';
    try {
      await window.JotChat.Sync.sendMessage(currentChatId, { type: 'text', text: text });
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

  // 4. Настройка профиля и облака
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
        document.getElementById('ydHubToken').value = hub.token || '';
        document.getElementById('ydHubProxy').value = hub.proxy || '';
        document.getElementById('ydHubClientId').value = hub.clientId || '';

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
    myHub.token = document.getElementById('ydHubToken').value.trim();
    myHub.proxy = document.getElementById('ydHubProxy').value.trim();
    myHub.clientId = document.getElementById('ydHubClientId').value.trim();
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
      // Ник уже есть в облаке: пропускаем только если это наш же профиль (совпадают публичные ключи)
      if (!existing || existing.encPubKey !== remoteUser.encPubKey) {
        alert('Никнейм «' + cleanNick + '» уже занят в этом облачном хабе. Выберите другое имя.');
        setStatus('Никнейм занят');
        return;
      }

      // Обновляем локальный профиль (если сменилось отображаемое имя или реквизиты хаба)
      existing.name = name || cleanNick;
      existing.myHub = myHub;
      existing.publicHub = publicHub || myHub;
      await window.JotChat.DB.saveProfile(existing);
    } else {
      // Ник свободен: используем текущий профиль (если перенесли с другого облака) или генерируем новый
      var profileToSave = existing;
      if (!profileToSave) {
        profileToSave = await window.JotChat.Protocol.createProfile(cleanNick, name, myHub);
      } else {
        var hubTag = prov === 'github' ? (myHub.owner + '/' + myHub.repo) : (prov + '-hub');
        profileToSave.addr = cleanNick + '@' + hubTag;
        profileToSave.name = name || cleanNick;
        profileToSave.myHub = myHub;
      }

      if (publicHub) {
        profileToSave.publicHub = publicHub;
      } else {
        profileToSave.publicHub = myHub;
      }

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

// обновлённая версия функции с автоматическим назначением изолированного канала inbox/ch_<никнейм> для выбранного контакта из общего хаба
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

    // Исключаем самого себя из списка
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
        // Создаём изолированный канал для входящих этого собеседника
        var contactHub = Object.assign({}, profile.publicHub || profile.myHub, {
          inboxPath: 'inbox/ch_' + peerNick
        });

        await window.JotChat.DB.saveContact({
          addr: u.addr,
          name: u.name || peerNick,
          encPubKey: u.encPubKey,
          signPubKey: u.signPubKey || null,
          hub: contactHub,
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


    
// 5. Моя QR-визитка и сканер контактов
async function showMyQrModal() {
var profile = await window.JotChat.DB.getProfile();
if (!profile) return openProfileModal();
var cardStr = window.JotChat.Protocol.buildContactCard(profile);
document.getElementById('myCardAddrText').textContent = profile.addr;
var box = document.getElementById('myQrContainer');
box.innerHTML = '';
if (typeof window.renderQrSvg === 'function') {
var svg = window.renderQrSvg(cardStr);
box.innerHTML = svg || 'Визитка слишком длинная для QR — используйте кнопку копирования ниже';
}
document.getElementById('copyMyCardBtn').onclick = async function() {
await navigator.clipboard.writeText(cardStr);
setStatus('Визитка скопирована в буфер обмена');
};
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
var contact = window.JotChat.Protocol.parseContactCard(raw);
await window.JotChat.DB.saveContact(contact);
stopQrCamera();
document.getElementById('addContactModal').classList.remove('open');
await renderChatList();
await openChat(contact.addr);
setStatus('Контакт добавлен: ' + contact.name);
} catch (e) {
alert(e.message || 'Не удалось прочитать визитку');
}
}
// 6. Запуск цикла фоновой синхронизации
function startSyncLoop() {
window.JotChat.Sync.startPolling(async function(event, data) {
if (event === 'message_sent' || event === 'message_delivered' || event === 'message_error') {
await renderMessages(currentChatId);
await renderChatList(document.getElementById('chatSearchInput').value);
} else if (event === 'inbox_updated') {
setStatus('Обновлено в ' + formatTime(Date.now()));
await renderChatList(document.getElementById('chatSearchInput').value);
if (currentChatId) await renderMessages(currentChatId);
}
});
setStatus('Онлайн • E2EE активно');
}
  
// Привязка событий DOM
document.addEventListener('DOMContentLoaded', async function() {
  await window.JotChat.DB.initDB();

// 1. Автоматический перехват возврата от Dropbox OAuth (?code=...)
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


// Автоматический перехват возврата от Яндекс OAuth (#access_token=...)
if (window.location.hash && window.location.hash.indexOf('access_token=') !== -1) {
  var ydMatch = window.location.hash.match(/access_token=([^&]+)/);
  if (ydMatch && ydMatch[1]) {
    var ydToken = decodeURIComponent(ydMatch[1]);
    var savedYdClientId = sessionStorage.getItem('yd_temp_client_id') || '';
    sessionStorage.removeItem('yd_temp_client_id');
    history.replaceState(null, '', window.location.pathname + window.location.search);

    await openProfileModal();
    document.getElementById('hubProvider').value = 'yandex';
    toggleHubFields('yandex');
    if (savedYdClientId) {
      document.getElementById('ydHubClientId').value = savedYdClientId;
    }
    document.getElementById('ydHubToken').value = ydToken;
    setStatus('Яндекс Диск подключён — нажмите «Сохранить»');
  }
}

// Кнопка «Подключить Яндекс Диск (OAuth)»
var ydOAuthBtn = document.getElementById('ydOAuthBtn');
if (ydOAuthBtn) {
  ydOAuthBtn.onclick = function() {
    var cid = document.getElementById('ydHubClientId').value.trim();
    if (!cid) return alert('Сначала введите ClientID приложения из oauth.yandex.ru');

    sessionStorage.setItem('yd_temp_client_id', cid);
    var redirectUri = encodeURIComponent(window.location.origin + window.location.pathname);
    var ydAuthUrl = ['https', '://', 'oauth.', 'yandex.ru', '/authorize?response_type=token&client_id='].join('');

    window.location.href = ydAuthUrl + encodeURIComponent(cid) + '&redirect_uri=' + redirectUri;
  };
}

  

  
// 2. Кнопка «Подключить Dropbox (OAuth)»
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

    var redirectUri = encodeURIComponent(window.location.origin + window.location.pathname);
    var dbxAuthUrl = ['https', '://', 'www.', 'dropbox.com', '/oauth2/authorize?client_id='].join('');

    window.location.href = dbxAuthUrl + encodeURIComponent(appKey) +
      '&response_type=code&token_access_type=offline' +
      '&code_challenge=' + encodeURIComponent(challenge) +
      '&code_challenge_method=S256&redirect_uri=' + redirectUri;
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

  // Лайтбокс просмотра фото
  document.getElementById('closeLightboxBtn').onclick = function() {
    document.getElementById('lightboxModal').classList.remove('open');
  };
  document.getElementById('lightboxModal').onclick = function(e) {
    if (e.target.id === 'lightboxModal') {
      document.getElementById('lightboxModal').classList.remove('open');
    }
  };
  document.getElementById('copyLightboxBtn').onclick = async function() {
    var src = document.getElementById('lightboxImg').src;
    if (typeof copyImageToClipboard === 'function' && await copyImageToClipboard(src)) {
      setStatus('Фото скопировано в буфер обмена');
    } else {
      alert('Не удалось скопировать изображение');
    }
  };

  document.getElementById('sendMsgBtn').onclick = handleSendText;
  document.getElementById('messageInput').onkeydown = function(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendText();
    }
  };

  document.getElementById('attachPhotoBtn').onclick = function() {
    document.getElementById('attachPhotoInput').click();
  };
  document.getElementById('attachPhotoInput').onchange = function(e) {
    if (e.target.files[0]) handleAttachPhoto(e.target.files[0]);
    e.target.value = '';
  };

  document.getElementById('mobileBackBtn').onclick = function() {
    currentChatId = null;
    window.JotChat.Sync.setActiveChat(null);
    document.getElementById('appShell').classList.remove('chat-open');
  };

  document.getElementById('chatSearchInput').oninput = function(e) {
    renderChatList(e.target.value);
  };

  document.getElementById('themeToggleBtn').onclick = function() {
    document.body.classList.toggle('dark');
  };

  document.getElementById('forceSyncBtn').onclick = function() {
    setStatus('Проверка входящих...');
    window.JotChat.Sync.pollInbox();
  };

  // Экспорт и импорт приватных ключей профиля (синхронизация между телефоном и ПК)
  document.getElementById('exportSecretBtn').onclick = async function() {
    var profile = await window.JotChat.DB.getProfile();
    if (!profile) return;
    var secretStr = window.JotChat.Protocol.exportSecretIdentity(profile);
    await navigator.clipboard.writeText(secretStr);
    alert('Секретный ключ профиля скопирован! Передайте его на ваше второе устройство (не показывайте посторонним).');
  };

  document.getElementById('importSecretBtn').onclick = async function() {
    var raw = prompt('Вставьте строку JOTCHAT_SECRET:... с вашего первого устройства:');
    if (!raw) return;
    try {
      await window.JotChat.Protocol.importSecretIdentity(raw);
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






