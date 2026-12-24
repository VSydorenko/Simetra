// Клієнт MCP прогону: мережа його документа CIMD і сховище OAuth для SDK.
import dns from "node:dns"
import http from "node:http"
import https from "node:https"
import type { AddressInfo } from "node:net"
import type {
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client"
import { vi } from "vitest"

const PUBLIC_ADDRESS = "93.184.216.34"

export interface CimdNetwork {
  /** Документи за повною адресою `https://host/path`. */
  docs: Map<string, OAuthClientMetadata & { client_id: string }>
  /** Адреса, яку DNS дає хосту документа; решту хостів судить справжній DNS. */
  addresses: Map<string, string>
  /** Адреси документів, які сервер авторизації справді завантажив. */
  loaded: string[]
  close(): Promise<void>
}

/**
 * Підміна мережі під `safeFetch` ядра: `https.request` веде на локальний
 * сервер документів, але з'єднання кличе `lookup` ядра, а його `dns.lookup`
 * дає адресу з `addresses`. Тож політика адрес діє: заборонена адреса зупиняє
 * запит до сервера документів.
 */
export async function startCimdNetwork(): Promise<CimdNetwork> {
  const docs: CimdNetwork["docs"] = new Map()
  const addresses: CimdNetwork["addresses"] = new Map()
  const loaded: string[] = []
  const server = http.createServer((req, res) => {
    const url = `https://${req.headers.host}${req.url}`
    const doc = docs.get(url)
    loaded.push(url)
    res.statusCode = doc === undefined ? 404 : 200
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify(doc ?? {}))
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const { port } = server.address() as AddressInfo

  type Lookup = (
    host: string,
    options: dns.LookupOptions,
    done: (error: Error | null, address: unknown, family?: number) => void
  ) => void
  const realLookup = dns.lookup as unknown as Lookup
  const lookupSpy = vi.spyOn(dns, "lookup").mockImplementation(((
    host: string,
    options: dns.LookupOptions,
    done: Parameters<Lookup>[2]
  ) => {
    const address = addresses.get(host)
    if (address === undefined) return realLookup(host, options, done)
    done(null, [{ address, family: 4 }])
  }) as unknown as typeof dns.lookup)

  const requestSpy = vi.spyOn(https, "request").mockImplementation(((
    options: https.RequestOptions,
    onResponse: (res: http.IncomingMessage) => void
  ) => {
    const guarded = options.lookup as unknown as Lookup
    const { agent: _agent, ...rest } = options
    return http.request(
      {
        ...rest,
        port,
        headers: { ...options.headers, host: options.hostname ?? "" },
        lookup: ((host, asked, done) =>
          guarded(host, asked, (error, address, family) => {
            if (error !== null) return done(error, address, family)
            if (asked.all) done(null, [{ address: "127.0.0.1", family: 4 }])
            else done(null, "127.0.0.1", 4)
          })) as Lookup as unknown as http.RequestOptions["lookup"],
      },
      onResponse
    )
  }) as unknown as typeof https.request)

  return {
    docs,
    addresses,
    loaded,
    close: async () => {
      requestSpy.mockRestore()
      lookupSpy.mockRestore()
      await new Promise((done) => server.close(done))
    },
  }
}

/** Публікує документ клієнта за адресою `clientId` з публічною адресою хоста. */
export function publishClient(
  network: CimdNetwork,
  clientId: string,
  redirectUri: string
): OAuthClientMetadata {
  const metadata: OAuthClientMetadata = {
    client_name: "Test agent",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  }
  network.docs.set(clientId, { client_id: clientId, ...metadata })
  network.addresses.set(new URL(clientId).hostname, PUBLIC_ADDRESS)
  return metadata
}

/** Стан OAuth одного клієнта: його веде SDK, а тест читає. */
export class AgentCredentials implements OAuthClientProvider {
  readonly state = () => "agent-state"
  authorizationUrl: URL | undefined
  saved: StoredOAuthTokens | undefined
  private information: StoredOAuthClientInformation | undefined
  private verifier = ""
  private discovered: OAuthDiscoveryState | undefined
  constructor(
    readonly clientMetadataUrl: string,
    readonly redirectUrl: string,
    readonly clientMetadata: OAuthClientMetadata
  ) {}
  clientInformation = () => this.information
  saveClientInformation(information: StoredOAuthClientInformation): void {
    this.information = information
  }
  tokens = () => this.saved
  saveTokens(tokens: StoredOAuthTokens): void {
    this.saved = tokens
  }
  redirectToAuthorization(url: URL): void {
    this.authorizationUrl = url
  }
  // Стан розвідки дає SDK звірити `iss` відповіді з тим самим сервером
  discoveryState = () => this.discovered
  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.discovered = state
  }
  codeVerifier = () => this.verifier
  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier
  }
}
