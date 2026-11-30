export default {
  async fetch(): Promise<Response> {
    return new Response("collection-api: not built yet", { status: 200 });
  },
} satisfies ExportedHandler<Env>;
