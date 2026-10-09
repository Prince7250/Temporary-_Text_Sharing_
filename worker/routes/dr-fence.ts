import { D1Adapter } from '../db/d1';
export async function handleDrFence(r: any, env: any) {
  try {
    const d1 = new D1Adapter(env.DB);
    await d1.insertPaste({id: 'fence123', content: 'test', created_at: 1, expires_at: 2, password_hash: null, password_salt: null, max_views: null, views_remaining: null}, 2);
    return new Response('Inserted? BAD!');
  } catch(e: any) {
    return new Response('Error: ' + e.message);
  }
}
