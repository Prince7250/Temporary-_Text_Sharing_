const fs = require("fs");
const path = require("path");

const dest = path.join(__dirname, "dist-extension");

// Read URL from .env.production
const envProd = fs.readFileSync(path.join(__dirname, ".env.production"), "utf-8");
const baseUrlMatch = envProd.match(/VITE_EXTENSION_API_BASE_URL=(.+)/);
const baseUrl = baseUrlMatch ? baseUrlMatch[1].trim() : "https://temporary--text-sharing.princeagrawal7250.workers.dev";

const manifestPath = path.join(__dirname, "extension/manifest.json");
let manifest = fs.readFileSync(manifestPath, "utf-8");
manifest = manifest.replace(/"https:\/\/[^"]+\/\*"/g, `"${baseUrl}/*"`);
fs.writeFileSync(path.join(dest, "manifest.json"), manifest);

const iconsSrc = path.join(__dirname, "extension/icons");
const iconsDest = path.join(dest, "icons");
if (!fs.existsSync(iconsDest)) fs.mkdirSync(iconsDest, { recursive: true });

fs.readdirSync(iconsSrc).forEach(file => {
  fs.copyFileSync(path.join(iconsSrc, file), path.join(iconsDest, file));
});
console.log("Extension assets copied successfully.");
