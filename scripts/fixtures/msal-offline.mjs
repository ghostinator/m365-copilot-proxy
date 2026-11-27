export class PublicClientApplication {
  source = "{}";
  getTokenCache() {
    return {
      deserialize: source => { this.source = source; },
      serialize: () => this.source,
      getAllAccounts: async () => process.env.M365_TEST_MIGRATION === "1"
        ? Object.values(JSON.parse(this.source).Account ?? {}).map(account => ({
          username: account.username, tenantId: account.realm, localAccountId: account.local_account_id,
        }))
        : [{ username: "offline-fixture" }],
    };
  }
  async acquireTokenSilent({ account }) {
    const claims = { aud: "offline", iss: "offline", oid: account?.localAccountId ?? "offline", tid: account?.tenantId ?? "offline", exp: Math.floor(Date.now() / 1000) + 3600 };
    return { accessToken: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` };
  }
}
