// js/core/utils.js — Вспомогательные утилиты мессенджера (WebP, разметка текста, файлы, буфер обмена)

// 1. Сжатие изображений в WebP перед отправкой
function compressImageToWebP(file) {
  return new Promise(function(resolve) {
    var reader = new FileReader();
    reader.onload = function(e) {
      var img = new Image();
      img.onload = function() {
        var w = img.width, h = img.height, maxW = 1280;
        if (w > maxW) {
          h = Math.round((h * maxW) / w);
          w = maxW;
        }
        var canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        var dataUrl = canvas.toDataURL('image/webp', 0.8);
        resolve({
          hash: 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
          dataUrl: dataUrl,
          base64: dataUrl.split(',')[1]
        });
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

// 2. Рендер инлайн-разметки в сообщениях (ссылки, **жирный**, `код` с копированием)
function renderRichInline(container, rawText, interactive) {
  container.innerHTML = '';
  if (!rawText) return;

  var tokenRegex = /(https?:\/\/[^\s<>"']+|\*\*[^*\n]+?\*\*|`[^`\n]+?`)/g;
  var lastIndex = 0;
  var match;

  while ((match = tokenRegex.exec(rawText)) !== null) {
    if (match.index > lastIndex) {
      container.appendChild(document.createTextNode(rawText.slice(lastIndex, match.index)));
    }

    var token = match[1];

    if (token.indexOf('http://') === 0 || token.indexOf('https://') === 0) {
      var cleanUrl = token.replace(/[.,;:!?)]+$/, '');
      var trailing = token.slice(cleanUrl.length);
      if (interactive) {
        var a = document.createElement('a');
        a.className = 'external-url';
        a.href = cleanUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = cleanUrl;
        a.onclick = function(e) { e.stopPropagation(); };
        container.appendChild(a);
      } else {
        container.appendChild(document.createTextNode(cleanUrl));
      }
      if (trailing) {
        container.appendChild(document.createTextNode(trailing));
      }
    } else if (token.indexOf('**') === 0 && token.slice(-2) === '**') {
      var strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      container.appendChild(strong);
    } else if (token.charAt(0) === '`' && token.slice(-1) === '`') {
      var code = document.createElement('code');
      code.className = 'inline-code';
      code.textContent = token.slice(1, -1);
      if (interactive && navigator.clipboard) {
        code.title = 'Нажмите, чтобы скопировать';
        (function(codeEl, val) {
          codeEl.onclick = function(e) {
            e.stopPropagation();
            navigator.clipboard.writeText(val).then(function() {
              codeEl.classList.add('copied');
              setTimeout(function() { codeEl.classList.remove('copied'); }, 900);
            }).catch(function() {});
          };
        })(code, token.slice(1, -1));
      }
      container.appendChild(code);
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < rawText.length) {
    container.appendChild(document.createTextNode(rawText.slice(lastIndex)));
  }
}

// 3. Чтение документа/файла с подсчётом SHA-256 (для вложений в чат)
async function readFileWithHash(file) {
  var MAX_BYTES = 5 * 1024 * 1024; // Лимит 5 МБ для стабильной отправки в JSON-конверте
  if (file.size > MAX_BYTES) {
    throw new Error('Файл «' + file.name + '» превышает лимит 5 МБ');
  }

  var arrayBuf = await file.arrayBuffer();
  var hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuf);
  var hashArray = Array.from(new Uint8Array(hashBuffer));
  var hashHex = hashArray.map(function(b) { return b.toString(16).padStart(2, '0'); }).join('');

  var bytes = new Uint8Array(arrayBuf);
  var binChunks = [];
  var CHUNK = 0x8000;
  for (var i = 0; i < bytes.length; i += CHUNK) {
    binChunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
  }
  var b64 = btoa(binChunks.join(''));
  var mime = file.type || 'application/octet-stream';

  return {
    hash: hashHex,
    base64: b64,
    dataUrl: 'data:' + mime + ';base64,' + b64,
    mimeType: mime,
    name: file.name || 'file',
    size: file.size
  };
}

// 4. Копирование картинки в буфер обмена в формате PNG
async function copyImageToClipboard(imgSrc) {
  if (!imgSrc || !navigator.clipboard || typeof ClipboardItem === 'undefined') {
    return false;
  }
  try {
    var img = new Image();
    img.src = imgSrc;
    await new Promise(function(resolve, reject) {
      img.onload = resolve;
      img.onerror = reject;
    });

    var canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    canvas.getContext('2d').drawImage(img, 0, 0);

    var pngBlob = await new Promise(function(resolve) {
      canvas.toBlob(resolve, 'image/png');
    });
    if (!pngBlob) return false;

    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return true;
  } catch (e) {
    return false;
  }
}



// Сжатие любого фото в квадратный аватар 128x128 WebP (center-crop)
function compressAvatarToWebP(file, size) {
  size = size || 128;
  return new Promise(function(resolve, reject) {
    var reader = new FileReader();
    reader.onload = function(e) {
      var img = new Image();
      img.onload = function() {
        var canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        var ctx = canvas.getContext('2d');

        // Вырезаем квадрат по центру (cover)
        var minSide = Math.min(img.width, img.height);
        var sx = Math.floor((img.width - minSide) / 2);
        var sy = Math.floor((img.height - minSide) / 2);

        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        var dataUrl = canvas.toDataURL('image/webp', 0.8);
        resolve(dataUrl);
      };
      img.onerror = reject;
      img.src = e.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}
