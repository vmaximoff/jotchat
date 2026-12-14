// js/transport/drivers.js — Плагинные драйверы для Яндекс Диска, Dropbox и GitHub
(function() {
  window.JotChat = window.JotChat || {};

  var DBX_API_HOST = ['https', '://', 'api.', 'dropboxapi.com'].join('');
  var DBX_CONTENT_HOST = ['https', '://', 'content.', 'dropboxapi.com'].join('');
  var YD_API_HOST = ['https', '://', 'cloud-api.', 'yandex.net/v1/disk'].join('');
  var GH_API_HOST = ['https', '://', 'api.', 'github.com'].join('');

  // --- 1. ДРАЙВЕР ЯНДЕКС ДИСКА ---
  var YandexDriver = {
    async ensureInbox(token) {
      await fetch(YD_API_HOST + '/resources?path=' + encodeURIComponent('app:/inbox'), {
        method: 'PUT',
        headers: { 'Authorization': 'OAuth ' + token }
      }).catch(function() {});
    },

    async uploadEnvelope(hub, filename, envelopeObj) {
      await this.ensureInbox(hub.token);
      var path = 'app:/inbox/' + filename;
      var res = await fetch(YD_API_HOST + '/resources/upload?path=' + encodeURIComponent(path) + '&overwrite=true', {
        headers: { 'Authorization': 'OAuth ' + hub.token }
      });
      if (!res.ok) throw new Error('YD upload link ' + res.status);
      var data = await res.json();

      var putRes = await fetch(data.href, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(envelopeObj)
      });
      if (!putRes.ok) throw new Error('YD put ' + putRes.status);
    },

    async listInbox(myHub) {
      await this.ensureInbox(myHub.token);
      var res = await fetch(YD_API_HOST + '/resources?path=' + encodeURIComponent('app:/inbox') + '&limit=500', {
        headers: { 'Authorization': 'OAuth ' + myHub.token },
        cache: 'no-store'
      });
      if (!res.ok) return { files: [] };
      var data = await res.json();
      var items = (data && data._embedded && data._embedded.items) || [];
      return {
        files: items
          .filter(function(i) { return i.type === 'file' && i.name.endsWith('.json'); })
          .map(function(i) {
            return {
              fileId: i.name,
              path: i.path,
              createdAt: new Date(i.created).getTime()
            };
          })
      };
    },

    async downloadEnvelope(myHub, fileInfo) {
      var res = await fetch(YD_API_HOST + '/resources/download?path=' + encodeURIComponent(fileInfo.path), {
        headers: { 'Authorization': 'OAuth ' + myHub.token }
      });
      if (!res.ok) return null;
      var data = await res.json();
      var href = data.href;
      if (myHub.proxy) {
        var proxy = myHub.proxy.replace(/\/+$/, '');
        href = proxy + '/?url=' + encodeURIComponent(href) + '&_t=' + Date.now();
      }
      var fileRes = await fetch(href);
      return fileRes.ok ? await fileRes.json() : null;
    },

    async deleteEnvelopes(myHub, fileList) {
      for (var i = 0; i < fileList.length; i++) {
        await fetch(YD_API_HOST + '/resources?path=' + encodeURIComponent(fileList[i].path) + '&permanently=true', {
          method: 'DELETE',
          headers: { 'Authorization': 'OAuth ' + myHub.token }
        }).catch(function() {});
      }
    }



async checkUserRecord(myHub, nickname) {
  var path = 'app:/users/' + nickname + '.json';
  var res = await fetch(YD_API_HOST + '/resources/download?path=' + encodeURIComponent(path), {
    headers: { 'Authorization': 'OAuth ' + myHub.token }
  });
  if (res.status === 404) return null; // Имя свободно
  if (!res.ok) throw new Error('YD check user ' + res.status);
  var data = await res.json();
  var href = myHub.proxy
    ? myHub.proxy.replace(/\/+$/, '') + '/?url=' + encodeURIComponent(data.href)
    : data.href;
  var fileRes = await fetch(href);
  return fileRes.ok ? await fileRes.json() : null;
},

async registerUserRecord(myHub, nickname, recordObj) {
  await fetch(YD_API_HOST + '/resources?path=' + encodeURIComponent('app:/users'), {
    method: 'PUT',
    headers: { 'Authorization': 'OAuth ' + myHub.token }
  }).catch(function() {});

  var path = 'app:/users/' + nickname + '.json';
  // overwrite=false защищает от перезаписи при одновременной регистрации
  var res = await fetch(YD_API_HOST + '/resources/upload?path=' + encodeURIComponent(path) + '&overwrite=false', {
    headers: { 'Authorization': 'OAuth ' + myHub.token }
  });
  if (res.status === 409) throw new Error('NICKNAME_TAKEN');
  if (!res.ok) throw new Error('YD register ' + res.status);
  var data = await res.json();

  var putRes = await fetch(data.href, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(recordObj)
  });
  if (!putRes.ok) throw new Error('YD register put ' + putRes.status);
}

async listHubUsers(myHub) {
  var res = await fetch(YD_API_HOST + '/resources?path=' + encodeURIComponent('app:/users') + '&limit=200', {
    headers: { 'Authorization': 'OAuth ' + myHub.token },
    cache: 'no-store'
  });
  if (!res.ok) return [];
  var data = await res.json();
  var items = (data && data._embedded && data._embedded.items) || [];
  var jsonFiles = items.filter(function(i) { return i.type === 'file' && i.name.endsWith('.json'); });

  var users = await Promise.all(jsonFiles.map(async function(f) {
    try {
      var dlRes = await fetch(YD_API_HOST + '/resources/download?path=' + encodeURIComponent(f.path), {
        headers: { 'Authorization': 'OAuth ' + myHub.token }
      });
      if (!dlRes.ok) return null;
      var dlData = await dlRes.json();
      var href = myHub.proxy
        ? myHub.proxy.replace(/\/+$/, '') + '/?url=' + encodeURIComponent(dlData.href)
        : dlData.href;
      var fileRes = await fetch(href);
      return fileRes.ok ? await fileRes.json() : null;
    } catch (e) { return null; }
  }));

  return users.filter(Boolean);
}


    
    
  };

  // --- 2. ДРАЙВЕР DROPBOX (с автообновлением PKCE Refresh Token) ---
  var DropboxDriver = {
    async getAccessToken(hub) {
      if (hub.accessToken && hub.tokenExp && Date.now() < hub.tokenExp) {
        return hub.accessToken;
      }
      if (!hub.appKey || !hub.refreshToken) {
        return hub.accessToken; // Если в визитке зашит статический токен
      }
      var body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: hub.refreshToken,
        client_id: hub.appKey
      });
      var res = await fetch(DBX_API_HOST + '/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
      });
      if (!res.ok) throw new Error('DBX auth ' + res.status);
      var data = await res.json();
      hub.accessToken = data.access_token;
      hub.tokenExp = Date.now() + ((data.expires_in || 14400) - 300) * 1000;
      return hub.accessToken;
    },

    async uploadEnvelope(hub, filename, envelopeObj) {
      var token = await this.getAccessToken(hub);
      var res = await fetch(DBX_CONTENT_HOST + '/2/files/upload', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'Content-Type': 'application/octet-stream',
          'Dropbox-API-Arg': JSON.stringify({
            path: '/inbox/' + filename,
            mode: 'add',
            autorename: true,
            mute: true
          })
        },
        body: JSON.stringify(envelopeObj)
      });
      if (!res.ok) throw new Error('DBX upload ' + res.status);
    },

    async listInbox(myHub) {
      var token = await this.getAccessToken(myHub);
      var res = await fetch(DBX_API_HOST + '/2/files/list_folder', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ path: '/inbox' })
      });
      if (res.status === 409) return { files: [] }; // Папка ещё не создана
      if (!res.ok) throw new Error('DBX list ' + res.status);
      var data = await res.json();
      return {
        cursor: data.cursor,
        files: (data.entries || [])
          .filter(function(e) { return e['.tag'] === 'file' && e.name.endsWith('.json'); })
          .map(function(e) {
            return {
              fileId: e.name,
              path: e.path_lower,
              createdAt: new Date(e.client_modified || e.server_modified).getTime()
            };
          })
      };
    },

    async downloadEnvelope(myHub, fileInfo) {
      var token = await this.getAccessToken(myHub);
      var res = await fetch(DBX_CONTENT_HOST + '/2/files/download', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'Dropbox-API-Arg': JSON.stringify({ path: fileInfo.path })
        }
      });
      return res.ok ? await res.json() : null;
    },

    async deleteEnvelopes(myHub, fileList) {
      if (!fileList.length) return;
      var token = await this.getAccessToken(myHub);
      // Dropbox поддерживает пакетное удаление за 1 запрос (delete_batch)
      await fetch(DBX_API_HOST + '/2/files/delete_batch', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          entries: fileList.map(function(f) { return { path: f.path }; })
        })
      }).catch(function() {});
    }

async checkUserRecord(myHub, nickname) {
  var token = await this.getAccessToken(myHub);
  var res = await fetch(DBX_CONTENT_HOST + '/2/files/download', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Dropbox-API-Arg': JSON.stringify({ path: '/users/' + nickname + '.json' })
    }
  });
  if (res.status === 409) return null; // Файл не найден — имя свободно
  return res.ok ? await res.json() : null;
},

async registerUserRecord(myHub, nickname, recordObj) {
  var token = await this.getAccessToken(myHub);
  // mode: 'add' + autorename: false вызывает 409 Conflict, если файл уже занят
  var res = await fetch(DBX_CONTENT_HOST + '/2/files/upload', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/octet-stream',
      'Dropbox-API-Arg': JSON.stringify({
        path: '/users/' + nickname + '.json',
        mode: 'add',
        autorename: false,
        mute: true
      })
    },
    body: JSON.stringify(recordObj)
  });
  if (res.status === 409) throw new Error('NICKNAME_TAKEN');
  if (!res.ok) throw new Error('DBX register ' + res.status);
}


async listHubUsers(myHub) {
  var token = await this.getAccessToken(myHub);
  var res = await fetch(DBX_API_HOST + '/2/files/list_folder', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ path: '/users' })
  });
  if (!res.ok) return [];
  var data = await res.json();
  var entries = (data.entries || []).filter(function(e) {
    return e['.tag'] === 'file' && e.name.endsWith('.json');
  });

  var users = await Promise.all(entries.map(async function(e) {
    try {
      var dlRes = await fetch(DBX_CONTENT_HOST + '/2/files/download', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'Dropbox-API-Arg': JSON.stringify({ path: e.path_lower })
        }
      });
      return dlRes.ok ? await dlRes.json() : null;
    } catch (err) { return null; }
  }));

  return users.filter(Boolean);
}

    
  };

  // --- 3. ДРАЙВЕР GITHUB (с ETag и безопасным удалением без force-push гонок) ---
  var GitHubDriver = {
    async uploadEnvelope(hub, filename, envelopeObj) {
      var url = GH_API_HOST + '/repos/' + hub.owner + '/' + hub.repo + '/contents/inbox/' + filename;
      var contentB64 = btoa(unescape(encodeURIComponent(JSON.stringify(envelopeObj))));
      var res = await fetch(url, {
        method: 'PUT',
        headers: {
          'Authorization': 'Bearer ' + hub.token,
          'Accept': 'application/vnd.github+json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          message: 'env ' + filename,
          content: contentB64
        })
      });
      if (!res.ok) throw new Error('GH upload ' + res.status);
    },

    async listInbox(myHub) {
      var url = GH_API_HOST + '/repos/' + myHub.owner + '/' + myHub.repo + '/contents/inbox';
      var headers = {
        'Authorization': 'Bearer ' + myHub.token,
        'Accept': 'application/vnd.github+json'
      };
      if (myHub._lastEtag) headers['If-None-Match'] = myHub._lastEtag;

      var res = await fetch(url, { headers: headers, cache: 'no-store' });
      if (res.status === 304) return { notModified: true, files: [] };
      if (res.status === 404) return { files: [] };
      if (!res.ok) throw new Error('GH list ' + res.status);

      myHub._lastEtag = res.headers.get('ETag');
      var list = await res.json();
      if (!Array.isArray(list)) return { files: [] };

      return {
        files: list
          .filter(function(f) { return f.type === 'file' && f.name.endsWith('.json'); })
          .map(function(f) {
            // Извлекаем timestamp из имени файла <ts>_<rand>.json
            var ts = Number(f.name.split('_')[0]) || Date.now();
            return {
              fileId: f.name,
              path: f.path,
              sha: f.sha,
              createdAt: ts
            };
          })
      };
    },

    async downloadEnvelope(myHub, fileInfo) {
      var url = GH_API_HOST + '/repos/' + myHub.owner + '/' + myHub.repo + '/contents/' + fileInfo.path;
      var res = await fetch(url, {
        headers: {
          'Authorization': 'Bearer ' + myHub.token,
          'Accept': 'application/vnd.github+json'
        }
      });
      if (!res.ok) return null;
      var data = await res.json();
      if (!data.content) return null;
      var jsonStr = decodeURIComponent(escape(atob(data.content.replace(/\n/g, ''))));
      return JSON.parse(jsonStr);
    },

    async deleteEnvelopes(myHub, fileList) {
      for (var i = 0; i < fileList.length; i++) {
        var f = fileList[i];
        var url = GH_API_HOST + '/repos/' + myHub.owner + '/' + myHub.repo + '/contents/' + f.path;
        await fetch(url, {
          method: 'DELETE',
          headers: {
            'Authorization': 'Bearer ' + myHub.token,
            'Accept': 'application/vnd.github+json',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            message: 'ttl cleanup ' + f.fileId,
            sha: f.sha
          })
        }).catch(function() {});
      }
    }


async checkUserRecord(myHub, nickname) {
  var url = GH_API_HOST + '/repos/' + myHub.owner + '/' + myHub.repo + '/contents/users/' + nickname + '.json';
  var res = await fetch(url, {
    headers: {
      'Authorization': 'Bearer ' + myHub.token,
      'Accept': 'application/vnd.github+json'
    },
    cache: 'no-store'
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('GH check user ' + res.status);
  var data = await res.json();
  var jsonStr = decodeURIComponent(escape(atob(data.content.replace(/\n/g, ''))));
  return JSON.parse(jsonStr);
},

async registerUserRecord(myHub, nickname, recordObj) {
  var url = GH_API_HOST + '/repos/' + myHub.owner + '/' + myHub.repo + '/contents/users/' + nickname + '.json';
  var contentB64 = btoa(unescape(encodeURIComponent(JSON.stringify(recordObj))));
  // Без поля sha GitHub API вернёт 422 Unprocessable Entity, если файл уже существует
  var res = await fetch(url, {
    method: 'PUT',
    headers: {
      'Authorization': 'Bearer ' + myHub.token,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message: 'register user ' + nickname,
      content: contentB64
    })
  });
  if (res.status === 422) throw new Error('NICKNAME_TAKEN');
  if (!res.ok) throw new Error('GH register ' + res.status);
}

    async listHubUsers(myHub) {
  var url = GH_API_HOST + '/repos/' + myHub.owner + '/' + myHub.repo + '/contents/users';
  var res = await fetch(url, {
    headers: {
      'Authorization': 'Bearer ' + myHub.token,
      'Accept': 'application/vnd.github+json'
    },
    cache: 'no-store'
  });
  if (!res.ok) return [];
  var list = await res.json();
  if (!Array.isArray(list)) return [];

  var jsonFiles = list.filter(function(f) { return f.type === 'file' && f.name.endsWith('.json'); });

  var users = await Promise.all(jsonFiles.map(async function(f) {
    try {
      var fRes = await fetch(f.url, {
        headers: {
          'Authorization': 'Bearer ' + myHub.token,
          'Accept': 'application/vnd.github+json'
        }
      });
      if (!fRes.ok) return null;
      var data = await fRes.json();
      var jsonStr = decodeURIComponent(escape(atob(data.content.replace(/\n/g, ''))));
      return JSON.parse(jsonStr);
    } catch (e) { return null; }
  }));

  return users.filter(Boolean);
}

    
    
  };

  window.JotChat.Drivers = {
    yandex: YandexDriver,
    dropbox: DropboxDriver,
    github: GitHubDriver
  };
})();
