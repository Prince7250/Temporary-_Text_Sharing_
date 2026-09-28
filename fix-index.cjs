const fs = require('fs');
let html = fs.readFileSync('index.html', 'utf8');

// The replacement using regex might fail if it's . So we just replace all forms of Txtli ... Share Text.
html = html.replace(/Txtli[^S]+Share Text Privately, in Seconds/, 'Txtli — Share Text Privately, in Seconds');

// Remove the json ld
html = html.replace(/\s*<script type="application\/ld\+json">\s*\{[\s\S]*?\}\s*<\/script>/, '');

fs.writeFileSync('index.html', html, 'utf8');
