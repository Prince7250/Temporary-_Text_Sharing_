with open('worker/db/d1.ts', 'r') as f:
    content = f.read()
content = content.replace("console.log('insertPaste results:', JSON.stringify(results)); await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);", "await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);")
with open('worker/db/d1.ts', 'w') as f:
    f.write(content)

with open('worker/__tests__/paste-service.test.ts', 'r') as f:
    content = f.read()
content = content.replace("console.log('mock insert:', id, storage.has(id)); if (storage.has(id)) {", "if (storage.has(id)) {")
with open('worker/__tests__/paste-service.test.ts', 'w') as f:
    f.write(content)
