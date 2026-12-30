
export async function POST(request) {
  return Response.json({ body: await request.text(), cookie: request.headers.get('cookie'), phase: [process.env.BUILD_MARKER, process.env.RUNTIME_MARKER, process.env.SHARED_PHASE] });
}
