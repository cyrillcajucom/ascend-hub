import { forwardToRoom, readCommand } from "@/app/room/room-proxy";

export const dynamic = "force-dynamic";

// What the owner says was wrong with a rejected or stopped session; the room checks the text.
export async function POST(request: Request) {
  const [id = ""] = new URL(request.url).pathname.split("/").slice(-2);
  if (!/^\d+-[0-9a-f]{6}$/.test(id)) return Response.json({ error: "SESSION_ID_INVALID" }, { status: 400 });
  const command = await readCommand(request);
  if ("error" in command) return command.error;
  return forwardToRoom(`/sessions/${id}/why`, { method: "POST", body: command.body });
}
