import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const PORT = 3000;
const server = createServer((req, res) => {
  const filePath = join(process.cwd(), 'public', 'index.html');
  if (existsSync(filePath)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(readFileSync(filePath, 'utf8'));
  } else {
    res.writeHead(404);
    res.end('File not found');
  }
});

server.listen(PORT, () => {
  console.log(`📱 trAInsact Mobile UI running on http://localhost:${PORT}`);
});
