import { checkSessionLog, type SessionHeader } from '@deepseek-ai/dsh-session'
import {
  ArraySessionData,
  SessionDataService,
  type SessionData,
  type SessionDataCreateOptions,
} from '@deepseek-ai/dsh-session-data'

/** In-memory SessionData provider for backend tests that own persistence handles. */
export default class TestSessionDataService extends SessionDataService {
  protected override async createData(
    header: SessionHeader,
    options: SessionDataCreateOptions,
  ): Promise<SessionData> {
    const log = checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot')
    return new ArraySessionData(log, this)
  }
}
