import { handleDrVerifyFailback } from './dr-verify';
export async function handleRunVerify(request: Request, env: any) {
  const req = new Request('http://localhost', {
    headers: { 'Authorization': `Bearer ${env.DR_ADMIN_TOKEN}` }
  });
  return handleDrVerifyFailback(req, env);
}
