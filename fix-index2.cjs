const fs = require('fs');
let html = fs.readFileSync('index.html', 'utf8');

const targetLine = html.match(/<meta name="twitter:title".*?\/>/);
if (targetLine) {
  html = html.replace(targetLine[0], '<meta name="twitter:title" content="Txtli — Share Text Privately, in Seconds" />');
}

fs.writeFileSync('index.html', html, 'utf8');
