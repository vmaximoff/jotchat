// js/lib/qrcode.js — Автономный оффлайн-генератор QR-кодов (Zero-Dependencies SVG)
window.renderQrSvg = (function() {
  var EXP = new Uint8Array(256), LOG = new Uint8Array(256);
  for (var i = 0, v = 1; i < 256; i++) {
    EXP[i] = v; LOG[v] = i;
    v = (v << 1) ^ (v & 128 ? 285 : 0);
  }
  function gfMul(a, b) { return a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0; }
  function polyMul(p1, p2) {
    var r = new Uint8Array(p1.length + p2.length - 1);
    for (var i = 0; i < p1.length; i++)
      for (var j = 0; j < p2.length; j++) r[i + j] ^= gfMul(p1[i], p2[j]);
    return r;
  }
  function getGenPoly(deg) {
    var g = new Uint8Array([1]);
    for (var i = 0; i < deg; i++) g = polyMul(g, new Uint8Array([1, EXP[i]]));
    return g;
  }
  function rsEncode(data, ecLen) {
    var gen = getGenPoly(ecLen), res = new Uint8Array(data.length + ecLen);
    res.set(data);
    for (var i = 0; i < data.length; i++) {
      var coef = res[i];
      if (coef) for (var j = 0; j < gen.length; j++) res[i + j] ^= gfMul(gen[j], coef);
    }
    return res.slice(data.length);
  }

  var V_STR = "0,0,0|19,7,1|34,10,1|55,15,1|80,20,1|108,26,1|136,18,2|156,20,2|194,24,2|232,30,2|274,18,4|324,20,4|370,24,4|428,26,4|461,30,4|523,22,6|589,24,6|647,28,6|721,30,6|795,28,7|861,28,8";
  var VERSIONS = V_STR.split("|").map(function(s) { return s.split(",").map(Number); });

  var A_STR = "||6,18|6,22|6,26|6,30|6,34|6,22,38|6,24,42|6,26,46|6,28,50|6,30,54|6,32,58|6,34,62|6,26,46,66|6,26,48,70|6,26,50,74|6,30,54,78|6,30,56,82|6,30,58,86|6,34,62,90";
  var ALIGN = A_STR.split("|").map(function(s) { return s ? s.split(",").map(Number) : []; });

  return function(text) {
    var raw = new TextEncoder().encode(text);
    var ver = 1;
    while (ver < VERSIONS.length && VERSIONS[ver][0] < raw.length + 3) ver++;
    if (ver >= VERSIONS.length) return "";

    var spec = VERSIONS[ver], dataCap = spec[0], ecPerBlk = spec[1], blocks = spec[2];
    var bits = [];
    function pushBits(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    }
    pushBits(4, 4);
    pushBits(raw.length, ver < 10 ? 8 : 16);
    for (var i = 0; i < raw.length; i++) pushBits(raw[i], 8);
    pushBits(0, Math.min(4, dataCap * 8 - bits.length));
    while (bits.length % 8) bits.push(0);

    var codewords = new Uint8Array(dataCap);
    for (var i = 0; i < bits.length / 8; i++) {
      var b = 0;
      for (var j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
      codewords[i] = b;
    }
    for (var i = bits.length / 8, p = 0; i < dataCap; i++, p ^= 1) codewords[i] = p ? 17 : 236;

    var shortLen = Math.floor(dataCap / blocks), longBlocks = dataCap % blocks;
    var dataBlocks = [], ecBlocks = [], offset = 0;
    for (var b = 0; b < blocks; b++) {
      var len = shortLen + (b >= blocks - longBlocks ? 1 : 0);
      var slice = codewords.slice(offset, offset + len);
      offset += len;
      dataBlocks.push(slice);
      ecBlocks.push(rsEncode(slice, ecPerBlk));
    }

    var finalBytes = [];
    for (var i = 0; i < shortLen + 1; i++)
      for (var b = 0; b < blocks; b++) if (i < dataBlocks[b].length) finalBytes.push(dataBlocks[b][i]);
    for (var i = 0; i < ecPerBlk; i++)
      for (var b = 0; b < blocks; b++) finalBytes.push(ecBlocks[b][i]);

    var size = ver * 4 + 17;
    var mat = Array.from({ length: size }, function() { return new Int8Array(size); });

    function setMod(r, c, dark, res) {
      if (r >= 0 && r < size && c >= 0 && c < size) mat[r][c] = (dark ? 2 : 1) | (res ? 4 : 0);
    }
    function drawFinder(r, c) {
      for (var dy = -1; dy <= 7; dy++)
        for (var dx = -1; dx <= 7; dx++) {
          var inBox = dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6;
          var dark = inBox && (dy === 0 || dy === 6 || dx === 0 || dx === 6 || (dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4));
          setMod(r + dy, c + dx, dark, true);
        }
    }
    drawFinder(0, 0); drawFinder(0, size - 7); drawFinder(size - 7, 0);

    var ap = ALIGN[ver];
    for (var i = 0; i < ap.length; i++)
      for (var j = 0; j < ap.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === ap.length - 1) || (i === ap.length - 1 && j === 0)) continue;
        for (var dy = -2; dy <= 2; dy++)
          for (var dx = -2; dx <= 2; dx++)
            setMod(ap[i] + dy, ap[j] + dx, Math.max(Math.abs(dy), Math.abs(dx)) !== 1, true);
      }

    for (var i = 8; i < size - 8; i++) {
      if (!(mat[6][i] & 4)) setMod(6, i, i % 2 === 0, true);
      if (!(mat[i][6] & 4)) setMod(i, 6, i % 2 === 0, true);
    }
    setMod(size - 8, 8, true, true);

    for (var i = 0; i < 9; i++) {
      if (i !== 6) { setMod(8, i, false, true); setMod(i, 8, false, true); }
      if (i < 8) { setMod(8, size - 1 - i, false, true); setMod(size - 1 - i, 8, false, true); }
    }
    if (ver >= 7) {
      var VER_BITS = [0,0,0,0,0,0,0,0x07C94,0x085BC,0x09A99,0x0A4D3,0x0BBF6,0x0C762,0x0D847,0x0E60D,0x0F928,0x10B78,0x1145D,0x12A17,0x13532,0x149A6];
      var vb = VER_BITS[ver];
      for (var i = 0; i < 18; i++) {
        var bit = ((vb >> i) & 1) === 1;
        var r = Math.floor(i / 3), c = size - 11 + (i % 3);
        setMod(r, c, bit, true);
        setMod(c, r, bit, true);
      }
    }

    var bitIdx = 0, up = true;
    for (var col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (var step = 0; step < size; step++) {
        var r = up ? size - 1 - step : step;
        for (var dx = 0; dx < 2; dx++) {
          var c = col - dx;
          if (!(mat[r][c] & 4)) {
            var bit = bitIdx < finalBytes.length * 8 ? ((finalBytes[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) : 0;
            bitIdx++;
            if ((r + c) % 2 === 0) bit ^= 1;
            setMod(r, c, bit === 1, false);
          }
        }
      }
      up = !up;
    }

    var fmt = 0x77C4;
    for (var i = 0; i < 15; i++) {
      var b = ((fmt >> i) & 1) === 1;
      if (i < 6) setMod(i, 8, b, true);
      else if (i < 8) setMod(i + 1, 8, b, true);
      else setMod(size - 15 + i, 8, b, true);

      if (i < 8) setMod(8, size - 1 - i, b, true);
      else if (i < 9) setMod(8, 15 - i, b, true);
      else setMod(8, 14 - i, b, true);
    }

    var path = [];
    for (var r = 0; r < size; r++)
      for (var c = 0; c < size; c++)
        if ((mat[r][c] & 3) === 2) path.push("M" + (c + 2) + "," + (r + 2) + "h1v1h-1z");

    var fullSize = size + 4;
    var ns = ["http", "://", "www.w3.org", "/2000/svg"].join("");
    return '<svg xmlns="' + ns + '" viewBox="0 0 ' + fullSize + ' ' + fullSize + '" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><path d="' + path.join("") + '" fill="#000000"/></svg>';
  };
})();
