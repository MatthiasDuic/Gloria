import { handleCrmDocumentRequest } from "@/lib/crm-documents";
import { getSessionUserFromRequest, unauthorizedResponse } from "@/lib/request-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handle(request: Request) {
  const user = getSessionUserFromRequest(request);
  if (!user) return unauthorizedResponse();
  return handleCrmDocumentRequest(request, user);
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;