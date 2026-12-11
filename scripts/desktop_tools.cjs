// Authenticated local Desktop tools transport; no GUI automation or session restarts.
const net = require('node:net');
let raw = '';
process.stdin.on('data', chunk => raw += chunk);
process.stdin.on('end', () => {
  const pipe = process.env.CODEX_APP_TOOLS_PIPE_PATH;
  if (!pipe) { process.stdout.write(JSON.stringify({error:'Desktop tools connection is unavailable'})); return; }
  const request = JSON.parse(raw);
  const socket = net.connect(pipe);
  let bytes = Buffer.alloc(0), finished = false;
  function finish(result) {
    if (finished) return;
    finished = true;
    process.stdout.write(JSON.stringify(result));
    socket.destroy();
  }
  socket.setTimeout(45000, () => finish({uncertain:true,error:'Desktop tools response timed out'}));
  socket.on('error', () => finish({error:'Desktop tools connection failed'}));
  socket.on('close', () => { if (!finished) finish({uncertain:true,error:'Desktop tools disconnected before acknowledging the request'}); });
  socket.on('connect', () => {
    const payload = Buffer.from(JSON.stringify(request));
    if (payload.length > 8 * 1024 * 1024) return finish({error:'Desktop request is too large'});
    const size = Buffer.alloc(4); size.writeUInt32LE(payload.length);
    socket.write(Buffer.concat([size,payload]));
  });
  socket.on('data', chunk => {
    bytes = Buffer.concat([bytes,chunk]);
    while (bytes.length >= 4) {
      const size = bytes.readUInt32LE(0);
      if (size > 8 * 1024 * 1024) return finish({error:'Desktop returned an oversized response'});
      if (bytes.length < 4 + size) return;
      const value = JSON.parse(bytes.subarray(4,4+size).toString());
      bytes = bytes.subarray(4+size);
      if (value.id === request.id) finish(value);
    }
  });
});
