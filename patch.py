with open('worker/__tests__/paste-service.test.ts', 'r') as f:
    content = f.read()
content = content.replace("\\'error\\'", "'error'")
with open('worker/__tests__/paste-service.test.ts', 'w') as f:
    f.write(content)
