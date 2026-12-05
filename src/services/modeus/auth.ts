import axios, { type AxiosInstance, type AxiosResponse } from "axios";
import { randomBytes } from "node:crypto";
import { config } from "../../config.js";
import { logger } from "../../logger.js";
import { prisma } from "../../db.js";
import { withModeusRetry } from "./http.js";

const MODEUS_TOKEN_KEY = "modeus_token";
const modeusClientId = "sKir7YQnOUu4G0eCfn3tTxnBfzca";
const modeusRedirect = "https://utmn.modeus.org/schedule-calendar/";

let cachedToken: { token: string; savedAt: number } | undefined;
let tokenRequest: Promise<string> | undefined;

function readCookie(response: AxiosResponse, name?: string): string {
  const cookies = response.headers["set-cookie"] ?? [];
  const cookie = cookies.find((value) => name ? value.startsWith(`${name}=`) : true);
  if (!cookie) throw new Error(`Expected authentication cookie${name ? ` ${name}` : ""} was missing`);
  return cookie.split(";")[0]!;
}

function matchOrThrow(value: string, pattern: RegExp, description: string): string {
  const match = value.match(pattern)?.[0];
  if (!match) throw new Error(`Modeus login response did not contain ${description}`);
  return match;
}

/** Maintains the legacy Modeus SAML request sequence; only structure and error checks are modernized. */
export class ModeusAuth {
  constructor(private readonly http: AxiosInstance = axios.create({ timeout: 30_000 })) {}

  async getToken(rejectedToken?: string): Promise<string> {
    if (tokenRequest) return tokenRequest;
    if (cachedToken && cachedToken.token !== rejectedToken && Date.now() - cachedToken.savedAt < config.MODEUS_TOKEN_TTL_SECONDS * 1000) {
      return cachedToken.token;
    }
    tokenRequest = this.loadToken(rejectedToken).finally(() => { tokenRequest = undefined; });
    return tokenRequest;
  }

  private async loadToken(rejectedToken?: string): Promise<string> {
    if (!rejectedToken) {
      const stored = await prisma.systemState.findUnique({ where: { key: MODEUS_TOKEN_KEY } });
      if (stored?.value && Date.now() - stored.updatedAt.getTime() < config.MODEUS_TOKEN_TTL_SECONDS * 1000) {
        cachedToken = { token: stored.value, savedAt: stored.updatedAt.getTime() };
        return stored.value;
      }
    }

    const token = await withModeusRetry("sign-in", () => this.authenticate());
    await prisma.systemState.upsert({
      where: { key: MODEUS_TOKEN_KEY },
      create: { key: MODEUS_TOKEN_KEY, value: token },
      update: { value: token },
    });
    cachedToken = { token, savedAt: Date.now() };
    return token;
  }

  private async authenticate(): Promise<string> {
    const nonce = randomBytes(20).toString("hex");
    const authorize = await this.http.get("https://auth.modeus.org/oauth2/authorize", {
      params: {
        response_type: "id_token token",
        client_id: modeusClientId,
        state: nonce,
        nonce,
        redirect_uri: modeusRedirect,
        scope: "openid",
      },
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 400,
    });
    const loginLocation = authorize.request.res.headers.location as string | undefined;
    if (!loginLocation) throw new Error("Modeus authorize response did not redirect to the identity provider");
    const tc01Cookie = readCookie(authorize);

    const fsLogin = await this.http.get(loginLocation, {
      headers: {
        Host: "fs.utmn.ru",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        Referer: "https://utmn.modeus.org/",
      },
    });
    const sessionCookie = readCookie(fsLogin);
    const adfsAction = matchOrThrow(fsLogin.data as string, /method="post" action="https:\/\/fs\.utmn\.ru:443\/adfs\/ls\?.*?">/g, "ADFS form action")
      .replace('method="post" action="', "").replace('">', "");
    const authBody = new URLSearchParams({
      UserName: config.UTMN_LOGIN,
      Password: config.UTMN_PASSWORD,
      AuthMethod: "FormsAuthentication",
    }).toString();

    const adfsResponse = await this.http.post(adfsAction, authBody, {
      headers: {
        Host: "fs.utmn.ru",
        Origin: "https://fs.utmn.ru",
        Referer: loginLocation,
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: sessionCookie,
      },
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 400,
    });
    const adfsRedirect = adfsResponse.request.res.headers.location as string | undefined;
    if (!adfsRedirect) throw new Error("ADFS credentials were rejected or the login redirect was missing");
    const msisAuthCookie = readCookie(adfsResponse);

    const samlForm = await this.http.get(adfsRedirect, {
      headers: { Host: "fs.utmn.ru", Cookie: `${msisAuthCookie}; ${sessionCookie}` },
    });
    const samlResponse = matchOrThrow(samlForm.data as string, /<input type="hidden" name="SAMLResponse" value=".*?" \/>/g, "SAMLResponse")
      .replace('<input type="hidden" name="SAMLResponse" value="', "").replace('" />', "");
    const relayState = matchOrThrow(samlForm.data as string, /<input type="hidden" name="RelayState" value=".*?" \/>/g, "RelayState")
      .replace('<input type="hidden" name="RelayState" value="', "").replace('" />', "");
    const samlBody = new URLSearchParams({ SAMLResponse: samlResponse, RelayState: relayState }).toString();

    const commonauth = await this.http.post("https://auth.modeus.org/commonauth", samlBody, {
      headers: { Origin: "https://fs.utmn.ru", Referer: "https://fs.utmn.ru/", "Content-Type": "application/x-www-form-urlencoded", Cookie: tc01Cookie },
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 400,
    });
    const finalLocation = commonauth.request.res.headers.location as string | undefined;
    if (!finalLocation) throw new Error("Modeus SAML callback did not redirect to the application");
    const callback = await this.http.post(finalLocation, samlBody, {
      headers: { Cookie: `${tc01Cookie}; ${readCookie(commonauth)}` },
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 400,
    });
    const tokenMatch = (callback.request.res.headers.location as string | undefined)?.match(/(?:#|&)id_token=([^&]+)/);
    if (!tokenMatch?.[1]) throw new Error("Modeus callback redirect did not contain an ID token");

    logger.info("Authenticated with Modeus using the preserved SAML flow");
    return decodeURIComponent(tokenMatch[1]);
  }
}
