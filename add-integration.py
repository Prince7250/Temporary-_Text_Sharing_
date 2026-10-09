with open('worker/index.ts', 'r') as f:
    content = f.read()

route = """        if (pathname === '/api/dr/test-integration') {
          const { runIntegrationTests } = await import('./routes/integration');
          return runIntegrationTests(request, env);
        }
"""
content = content.replace("if (pathname === '/api/dr/counts') {", route + "        if (pathname === '/api/dr/counts') {")

with open('worker/index.ts', 'w') as f:
    f.write(content)
