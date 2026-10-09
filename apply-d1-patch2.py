import re

with open('worker/db/d1.ts', 'r') as f:
    content = f.read()

with open('patch-d1.py', 'r') as f:
    patch = f.read()

match = re.search(r'return """(.*?)"""\n\ncontent = re\.sub', patch, re.DOTALL)
if match:
    replacement = match.group(1)
    
    start_idx = content.find("  async insertPaste(")
    end_idx = content.find("  async syncCreatePaste(")
    
    if start_idx != -1 and end_idx != -1:
        # Also replace createPayload if it exists
        cp_idx = content.find("  private createPayload(")
        if cp_idx != -1 and cp_idx < start_idx:
            start_idx = cp_idx
            
        new_content = content[:start_idx] + replacement + "\n" + content[end_idx:]
        with open('worker/db/d1.ts', 'w') as f2:
            f2.write(new_content)
        print("Patched successfully!")
    else:
        print(f"Could not find indices. start: {start_idx}, end: {end_idx}")
else:
    print("Could not extract replacement from patch-d1.py")
