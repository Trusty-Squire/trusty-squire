export function isThirdPartyVaultsEnabled(): boolean {
  return /^(1|true|yes)$/i.test(process.env.NEXT_PUBLIC_ENABLE_THIRD_PARTY_VAULTS?.trim() ?? "");
}
