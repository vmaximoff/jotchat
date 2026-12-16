// js/core/crypto.js — Сквозное шифрование Dead-Drop Messenger (ECDH P-256 + ECDSA P-256 + AES-256-GCM)
(function() {
  window.JotChat = window.JotChat || {};

  function bufToB64(buf) {
    var bytes = new Uint8Array(buf);
    var bin = '';
    for (var i = 0; i < bytes.byteLength; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
  }

  function b64ToBuf(b64) {
    if (!b64) return new ArrayBuffer(0);
    var s = String(b64);
    var commaIdx = s.indexOf(',');
    if (commaIdx !== -1) s = s.slice(commaIdx + 1);
    s = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4 !== 0) s += '=';
    var bin = atob(s);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes.buffer;
  }

  function bufToHex(buf) {
    return Array.from(new Uint8Array(buf))
      .map(function(b) { return b.toString(16).padStart(2, '0'); })
      .join('');
  }

  async function sha256Hex(str) {
    var digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return bufToHex(digest);
  }

  // 1. Генерация ключей нового профиля (Шифрование ECDH + Подпись ECDSA)
  async function generateIdentityKeys() {
    var encPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveKey']
    );
    var signPair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );

    return {
      encPubB64: bufToB64(await crypto.subtle.exportKey('spki', encPair.publicKey)),
      encPrivJwk: await crypto.subtle.exportKey('jwk', encPair.privateKey),
      signPubB64: bufToB64(await crypto.subtle.exportKey('spki', signPair.publicKey)),
      signPrivJwk: await crypto.subtle.exportKey('jwk', signPair.privateKey)
    };
  }

  // 2. Упаковка сообщения в анонимный транспортный конверт (Sealed Sender)
  async function sealEnvelope(innerMessage, recipientCard, myIdentity) {
    // Импорт публичного ключа получателя
    var recipientPubKey = await crypto.subtle.importKey(
      'spki',
      b64ToBuf(recipientCard.encPubKey),
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    );

    // Генерация одноразовой (эфемерной) пары ключей для Forward Secrecy
    var ephPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveKey']
    );

    // Вывод общего симметричного ключа AES-256-GCM
    var aesKey = await crypto.subtle.deriveKey(
      { name: 'ECDH', public: recipientPubKey },
      ephPair.privateKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );

    // Подпись полезной нагрузки нашим приватным ключом ECDSA
    var mySignPriv = await crypto.subtle.importKey(
      'jwk',
      myIdentity.signPrivJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign']
    );

    var payloadToSign = JSON.stringify(innerMessage);
    var sigBuf = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      mySignPriv,
      new TextEncoder().encode(payloadToSign)
    );

    var signedBundle = JSON.stringify({
      msg: innerMessage,
      sig: bufToB64(sigBuf),
      senderSignPub: myIdentity.signPubB64
    });

    var iv = crypto.getRandomValues(new Uint8Array(12));
    var cipherBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv },
      aesKey,
      new TextEncoder().encode(signedBundle)
    );

    var toHash = await sha256Hex(recipientCard.addr.toLowerCase());

    return {
      v: 1,
      toHint: toHash.slice(0, 8), // Короткий хеш адреса для быстрой фильтрации в общем хабе
      ephemeralPubKey: bufToB64(await crypto.subtle.exportKey('spki', ephPair.publicKey)),
      iv: bufToB64(iv.buffer),
      ciphertext: bufToB64(cipherBuf)
    };
  }

  // 3. Попытка расшифровать входящий конверт нашим приватным ключом
  async function unsealEnvelope(envelope, myIdentity, knownContactsMap) {
    if (!envelope || envelope.v !== 1 || !envelope.ciphertext) return null;

    // Быстрая проверка по toHint
  //  var myHint = (await sha256Hex(myIdentity.addr.toLowerCase())).slice(0, 8);
  //  if (envelope.toHint && envelope.toHint !== myHint) return null;
// DEPRECATED
    
    try {
      var ephPubKey = await crypto.subtle.importKey(
        'spki',
        b64ToBuf(envelope.ephemeralPubKey),
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );

      var myEncPriv = await crypto.subtle.importKey(
        'jwk',
        myIdentity.encPrivJwk,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveKey']
      );

      var aesKey = await crypto.subtle.deriveKey(
        { name: 'ECDH', public: ephPubKey },
        myEncPriv,
        { name: 'AES-GCM', length: 256 },
        false,
        ['decrypt']
      );

      var plainBuf = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: new Uint8Array(b64ToBuf(envelope.iv)) },
        aesKey,
        b64ToBuf(envelope.ciphertext)
      );

      var bundle = JSON.parse(new TextDecoder().decode(plainBuf));
      var msg = bundle.msg;

      // Проверка цифровой подписи отправителя
      var expectedSignPub = (msg.from === myIdentity.addr)
        ? myIdentity.signPubB64
        : (knownContactsMap[msg.from] && knownContactsMap[msg.from].signPubKey) || bundle.senderSignPub;

      var verified = false;
      if (expectedSignPub && bundle.sig) {
        var verifyKey = await crypto.subtle.importKey(
          'spki',
          b64ToBuf(expectedSignPub),
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['verify']
        );
        verified = await crypto.subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          verifyKey,
          b64ToBuf(bundle.sig),
          new TextEncoder().encode(JSON.stringify(msg))
        );
      }

      return {
        message: bundle.msg,
        verified: verified,
        senderSignPub: bundle.senderSignPub || null
      };



    } catch (e) {
      // Конверт адресован не нам или повреждён
      return null;
    }
  }

  window.JotChat.Crypto = {
    bufToB64: bufToB64,
    b64ToBuf: b64ToBuf,
    sha256Hex: sha256Hex,
    generateIdentityKeys: generateIdentityKeys,
    sealEnvelope: sealEnvelope,
    unsealEnvelope: unsealEnvelope
  };
})();
