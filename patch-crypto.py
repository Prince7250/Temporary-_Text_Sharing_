with open('worker/utils/crypto.ts', 'r') as f:
    content = f.read()

content = content.replace("salt: saltBuffer,", "salt: saltBuffer.buffer as ArrayBuffer,")
content = content.replace("salt: bufToHex(saltBuffer)", "salt: bufToHex(saltBuffer.buffer as ArrayBuffer)")
content = content.replace("    keyBuffer,\n    { name: 'AES-GCM' },", "    keyBuffer.buffer as ArrayBuffer,\n    { name: 'AES-GCM' },")
content = content.replace("{ name: 'AES-GCM', iv },", "{ name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },")
content = content.replace("    ct\n  );", "    ct.buffer as ArrayBuffer\n  );")

with open('worker/utils/crypto.ts', 'w') as f:
    f.write(content)
