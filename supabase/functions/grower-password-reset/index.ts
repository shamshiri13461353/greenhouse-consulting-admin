import { createClient } from "npm:@supabase/supabase-js@2.58.0";

const allowedOrigins = new Set([
  "https://app.peyvandgostar.com",
  "https://greenhouse-grower-test.netlify.app",
  "https://shamshiri13461353.github.io",
  "http://localhost:5173",
  "http://localhost:4173",
]);
function corsHeaders(origin: string | null) {
  const allowed = origin && allowedOrigins.has(origin) ? origin : "https://app.peyvandgostar.com";
  return { "Access-Control-Allow-Origin": allowed, "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS", "Vary": "Origin" };
}
function json(status: number, body: Record<string, unknown>, origin: string | null) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders(origin), "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
function toEnglishDigits(value: string) {
  return value.replace(/[۰-۹]/g, d => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d))).replace(/[٠-٩]/g, d => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
}
function normalizePhone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let phone = toEnglishDigits(value).replace(/[\s()-]/g, "");
  if (phone.startsWith("+98")) phone = "0" + phone.slice(3);
  else if (phone.startsWith("0098")) phone = "0" + phone.slice(4);
  else if (phone.startsWith("98") && phone.length === 12) phone = "0" + phone.slice(2);
  return /^09\d{9}$/.test(phone) ? phone : null;
}
Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(origin) });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" }, origin);
  const url = Deno.env.get("SUPABASE_URL");
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !service) return json(500, { error: "server_configuration_error" }, origin);
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json(400, { error: "invalid_json" }, origin); }
  const phone = normalizePhone(body.phone);
  const password = typeof body.password === "string" ? body.password : "";
  if (!phone || password.length < 6 || password.length > 72) return json(400, { error: "invalid_input" }, origin);

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const now = new Date().toISOString();
  try {
    const { data: profiles, error: profileError } = await admin.from("user_profiles")
      .select("id").eq("phone", phone).eq("account_status", "active").limit(2);
    if (profileError || profiles?.length !== 1) return json(400, { error: "recovery_not_available_or_expired" }, origin);
    const userId = profiles[0].id;
    const { data: role, error: roleError } = await admin.from("user_roles")
      .select("user_id").eq("user_id", userId).eq("role_code", "grower").maybeSingle();
    const { data: authResult, error: authError } = await admin.auth.admin.getUserById(userId);
    const expectedEmail = `${phone}@grower.peyvandgostar.com`;
    if (profileError || roleError || authError || !role || (authResult.user?.email || "").toLowerCase() !== expectedEmail.toLowerCase()) {
      return json(400, { error: "recovery_not_available_or_expired" }, origin);
    }
    if (authResult.user?.banned_until && new Date(authResult.user.banned_until).getTime() > Date.now()) {
      return json(400, { error: "recovery_not_available_or_expired" }, origin);
    }

    // Atomically consume the verified recovery challenge before changing Auth.
    const { data: claim, error: claimError } = await admin.from("grower_phone_verifications")
      .update({ consumed_at: now }).eq("phone", phone).eq("purpose", "recovery")
      .not("verified_at", "is", null).is("consumed_at", null).gt("expires_at", now)
      .select("phone").maybeSingle();
    if (claimError || !claim) return json(400, { error: "recovery_not_available_or_expired" }, origin);

    const { error: updateError } = await admin.auth.admin.updateUserById(userId, { password });
    if (updateError) {
      // Restore the verified challenge only if this exact claim is still ours.
      await admin.from("grower_phone_verifications").update({ consumed_at: null })
        .eq("phone", phone).eq("purpose", "recovery").eq("consumed_at", now);
      console.error("grower-password-reset: Auth password update failed", updateError.message);
      return json(500, { error: "password_update_failed" }, origin);
    }
    return json(200, { success: true }, origin);
  } catch (error) {
    console.error("grower-password-reset: unexpected error", error instanceof Error ? error.message : "unknown");
    return json(500, { error: "temporary_service_error" }, origin);
  }
});