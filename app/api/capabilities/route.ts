import { demoPolicy } from "@/lib/demo/policy";

export const runtime = "nodejs";

export async function GET() {
  return Response.json(demoPolicy().capabilities, { headers: { "Cache-Control": "no-store" } });
}
