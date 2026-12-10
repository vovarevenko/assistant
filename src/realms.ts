import { type Config, MAIN_REALM } from './config.ts'
import {
  type Connector,
  type ConnectorServices,
  enabledConnectors,
} from './connectors.ts'
import { Deployer } from './deploy.ts'
import { Home } from './home.ts'
import { Projects } from './projects.ts'

/**
 * A realm: Telegram accounts with a memory, tools and projects of their own. One instance
 * serves several realms, and nothing of one realm reaches the agents of another: each has its
 * home repository, its connectors, its workspace and its sessions.
 */
export interface Realm {
  /** `main` for `.env`, the number for `.env.<number>`. */
  key: string
  config: Config
  home: Home
  projects: Projects
  connectors: Connector[]
  deployer: Deployer
}

/** The services of a realm, built from its configuration. Tests replace single parts. */
export function createRealm(
  config: Config,
  parts: Partial<Omit<Realm, 'key' | 'config'>> = {},
  services: ConnectorServices = {},
): Realm {
  return {
    key: config.realm,
    config,
    home: parts.home ?? new Home(config),
    projects: parts.projects ?? new Projects(config),
    connectors: parts.connectors ?? enabledConnectors(config, services),
    deployer: parts.deployer ?? new Deployer(config),
  }
}

/** Every realm of the instance, the main one first. */
export class Realms {
  readonly all: readonly Realm[]
  /** The realm of `.env`: its primary account administers the instance. */
  readonly main: Realm
  private readonly byKey = new Map<string, Realm>()
  private readonly byAccount = new Map<number, Realm>()

  constructor(realms: Realm[]) {
    const [main] = realms
    if (main?.key !== MAIN_REALM) throw new Error('The main realm comes first')
    this.all = realms
    this.main = main
    for (const realm of realms) {
      this.byKey.set(realm.key, realm)
      for (const id of realm.config.telegram.allowedUserIds)
        this.byAccount.set(id, realm)
    }
  }

  static from(configs: Config[], services: ConnectorServices = {}): Realms {
    return new Realms(configs.map(config => createRealm(config, {}, services)))
  }

  get(key: string): Realm | undefined {
    return this.byKey.get(key)
  }

  /** The realm a Telegram account belongs to. In a private chat the chat id is the account id. */
  ofAccount(id: number): Realm | undefined {
    return this.byAccount.get(id)
  }
}
