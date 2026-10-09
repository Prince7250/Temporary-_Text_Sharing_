export default {
  async fetch(req: Request, env: any) {
    return new Response(env.HYPERDRIVE.connectionString);
  }
}
