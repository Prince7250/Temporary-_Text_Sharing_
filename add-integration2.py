with open('worker/index.ts', 'r') as f:
    content = f.read()

route = """        if (pathname === '/api/dr/test-integration-pg') {
          const { checkStagingState } = await import('./routes/integration2');
          return checkStagingState(request, env);
        }
"""
content = content.replace("if (pathname === '/api/dr/test-integration') {", route + "        if (pathname === '/api/dr/test-integration') {")

with open('worker/index.ts', 'w') as f:
    f.write(content)
