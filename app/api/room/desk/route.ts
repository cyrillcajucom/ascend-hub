import { foreignHost, forwardToRoom } from "@/app/room/room-proxy";

export const dynamic = "force-dynamic";

// Every path on the Desk, and the project folders one may work on.
export function GET(request: Request) {
  return foreignHost(request) ?? forwardToRoom("/desk", { timeoutMs: 15_000 });
}
