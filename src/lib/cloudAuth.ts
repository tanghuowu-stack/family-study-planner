/**
 * cloudAuth.ts
 *
 * 封装 Supabase 登录、登出、session 查询、family/profile 初始化。
 * 所有方法在 Supabase 未配置时返回适当的 null/false，不抛出异常。
 */
import type { Session, User } from "@supabase/supabase-js";
import { supabase } from "./supabase";

export interface CloudProfile {
  id: string;
  family_id: string;
  display_name: string | null;
  role: string;
}

export interface CloudAuthState {
  session: Session | null;
  user: User | null;
  profile: CloudProfile | null;
  familyId: string | null;
}

/** 邮箱 + 密码登录 */
export async function signIn(email: string, password: string): Promise<string | null> {
  if (!supabase) return "Supabase 未配置";
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  return error ? error.message : null;
}

/** 退出登录 */
export async function signOut(): Promise<void> {
  if (!supabase) return;
  await supabase.auth.signOut();
}

// 记住"这个账号属于哪个家庭"（2026-12-12）：打开时不必先等 profiles 查询（新加坡节点一个来回约 1 秒）
// 就能开始拉数据；profiles 照样在旁边查，结果不一样以查到的为准。只存 id，不存任何令牌。
const familyCacheKey = (userId: string) => `cloud_family_v1:${userId}`;

function rememberFamily(userId: string, familyId: string): void {
  try { globalThis.localStorage?.setItem(familyCacheKey(userId), familyId); } catch { /* 存不下就每次查 */ }
}

/** 本机已登录、并且上次查到过家庭：直接给出那个家庭 id（不发网络请求，令牌过期时 getSession 会先续期） */
export async function peekCachedFamilyId(): Promise<string | null> {
  if (!supabase) return null;
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user) return null;
  try { return globalThis.localStorage?.getItem(familyCacheKey(session.user.id)) ?? null; } catch { return null; }
}

/**
 * 查询当前 session / user / profile / family_id。
 * 如果 profile 不存在，自动创建 family + profile。
 */
export async function loadAuthState(): Promise<CloudAuthState> {
  const empty: CloudAuthState = { session: null, user: null, profile: null, familyId: null };
  if (!supabase) return empty;

  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user) return empty;
  const user = session.user;

  // 查询是否已有 profile
  const { data: existing } = await supabase
    .from("profiles")
    .select("id, family_id, display_name, role")
    .eq("id", user.id)
    .maybeSingle();

  if (existing) {
    rememberFamily(user.id, existing.family_id);
    return { session, user, profile: existing as CloudProfile, familyId: existing.family_id };
  }

  // profile 不存在：自动创建 family → profile
  const familyId = crypto.randomUUID();

  const { error: familyErr } = await supabase
    .from("families")
    .insert({ id: familyId, name: "家庭学习计划" });

  if (familyErr) {
    console.error("[cloudAuth] 创建 family 失败", familyErr);
    throw new Error(`创建家庭失败: ${familyErr.message}`);
  }

  const newProfile: CloudProfile = {
    id: user.id,
    family_id: familyId,
    display_name: "家庭账号",
    role: "member",
  };

  const { error: profileErr } = await supabase.from("profiles").insert(newProfile);
  if (profileErr) {
    console.error("[cloudAuth] 创建 profile 失败", profileErr);
    throw new Error(`创建账号信息失败: ${profileErr.message}`);
  }

  rememberFamily(user.id, familyId);
  return { session, user, profile: newProfile, familyId };
}
