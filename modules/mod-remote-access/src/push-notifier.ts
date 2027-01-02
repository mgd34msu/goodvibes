/**
 * Brings notifications to the places a device is told at: its browser, or an app through Apple or Firebase. One that does
 * not get through waits in the database, and is tried again for a day while what it tells about is still so.
 */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { onceAfterImport } from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import { isStorageError, NEXT_TRY_MS, regularJob, StoreWhenPossible, unrefTimer } from '@goodvibes/sandbox';
import {
  DEFAULT_VAPID_SUBJECT, dispatchApnsNotification, dispatchFcmNotification, encryptWebPushPayload, isPushPlatform, isValidVapidSubject,
  signVapidJwt, validatePushEndpoint, type NativePushSecretStorePort,
} from './native-push.ts';
import { askPushService, lastsSeconds, PUSH_LASTS_MS, PushLaterError, whyRefused, type PushDelivery, type PushRequestOptions } from './push-service.ts';

export interface PushMessage {
  readonly title: string;
  readonly body: string;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
}

export type PushDispatcherFn = (endpoint: string, payload: PushMessage) => Promise<{ readonly delivered: boolean }>;

/** What a device is to be told, and what decides whether it still is when it has to be tried again. */
export interface Notice extends PushMessage {
  readonly deviceId: string;
  /** What it is about. A later one about the same takes its place while it waits. */
  readonly about: string;
  /** Only for a device that has one of these rights. None for any device. */
  readonly scopes: readonly string[];
}

export interface UndeliveredNotice extends Notice {
  readonly deviceName: string;
  readonly attempts: number;
  readonly reason: string;
}

export interface NoticeHooks {
  /** Whether what it tells about is still so. */
  readonly isStillSo?: ((notice: { readonly about: string; readonly createdAt: number }) => boolean) | undefined;
  /** Hears of one that a device got, once for each place it is told at. */
  readonly onArrived?: ((notice: { readonly about: string }) => void) | undefined;
  /** Hears of one that did not arrive and is not tried again. */
  readonly onUndelivered?: ((notice: UndeliveredNotice) => void) | undefined;
}

interface PushNotifierDeps extends NoticeHooks, Pick<PushRequestOptions, 'dnsLookupFn' | 'requestFn'> {
  readonly now: () => number;
  /** The pair a browser was asked with, by its public key, or this machine's own without one. */
  readonly vapidKeys: (madeWith: string | null) => { readonly publicKeyBase64Url: string; readonly privateKeyPem: string } | undefined;
  /** Hears when a place was forgotten. */
  readonly onPlacesChanged: () => void;
  readonly secrets: NativePushSecretStorePort | undefined;
  readonly extraSecrets: () => readonly string[];
  readonly dispatcher: PushDispatcherFn | undefined;
}

interface Place {
  readonly id: string;
  readonly device_id: string;
  readonly endpoint: string;
  readonly p256dh: string | null;
  readonly auth: string | null;
  readonly platform: string | null;
  readonly device_token: string | null;
  readonly topic: string | null;
  readonly vapid_key: string | null;
}

interface WaitingRow {
  readonly id: string;
  readonly subscription_id: string;
  readonly device_id: string;
  readonly title: string;
  readonly body: string;
  readonly data_json: string | null;
  readonly about: string;
  readonly scopes_json: string;
  readonly created_at: number;
  readonly not_before: number;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly is_told: number;
}

/** `gone` when that place takes no notifications any more and is forgotten, `unwanted` when it was taken back meanwhile. */
type Outcome = 'arrived' | 'gone' | 'unwanted';

const PAUSES_MS = [10_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000] as const;
/** The way to the service can be back at any moment. */
const AWAY_PAUSE_MS = 60_000;
/** `setTimeout` takes no more. */
const MAX_TIMER_MS = 2_147_483_647;

const NO_MORE_THERE = 'This device takes no notifications any more. Switch them on there again.';

const PLACES = 'SELECT id, device_id, endpoint, p256dh, auth, platform, device_token, topic, vapid_key FROM mod_push_subscriptions';

const keyOf = ({ id, subscription_id: placeId }: WaitingRow): string => `${id}\0${placeId}`;

/** A place that could not be told lately. */
interface Holdup {
  /** How many tries in a row. */
  readonly count: number;
  /** When the next one is due. */
  readonly until: number;
}

export class PushNotifier {
  private readonly ending = new AbortController();
  private readonly underWay = new Set<string>();
  /** By place. Until one gets through there, only one of those that wait is tried at a time. */
  private readonly holdups = new Map<string, Holdup>();
  /** By place, for one that was tried last at a service that asked to be left alone. */
  private readonly quietUntil = new Map<string, number>();
  /** By place, the last notification that was taken or refused there for good. */
  private readonly lastAnswers = new Map<string, { readonly id: string; readonly isTaken: boolean }>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private isResumed = false;
  /** What has become of notifications. */
  private readonly later = new StoreWhenPossible('Storing what has become of a notification to your devices', () => this.ending.signal.aborted);
  /** Notifications that wait only in memory so far. */
  private readonly unstored = new Set<string>();

  constructor(private readonly db: Database, private readonly deps: PushNotifierDeps) {
    // Where the backup comes from, they may have been sent long ago.
    onceAfterImport(db, 'waiting-pushes', () => { db.query('DELETE FROM mod_waiting_pushes').run(); });
  }

  /** What waits stays for the next start. */
  dispose(): void {
    this.ending.abort();
    clearTimeout(this.timer);
  }

  /** Goes on with what an earlier run of GoodVibes has left, once it can be said whether that is still so. */
  resume(): void {
    if (this.ending.signal.aborted) return;
    this.isResumed = true;
    this.later.keep(() => {
      // One shows whether the others get through.
      for (const { id } of this.db.query<{ id: string }, []>('SELECT DISTINCT subscription_id AS id FROM mod_waiting_pushes').all()) {
        if (!this.holdups.has(id)) this.holdups.set(id, { count: 0, until: 0 });
      }
      this.tryDue();
    });
  }

  /** One try at every place of the device. Throws when it reached none of them and one refused it. */
  async sendOnce(deviceId: string, message: PushMessage): Promise<{ readonly sent: number }> {
    const places = this.placesOf(deviceId);
    // When this key can't be read, that is what the person has to hear.
    if (!this.deps.dispatcher && places.some(({ platform, p256dh, auth }) => (platform ?? 'webpush') === 'webpush' && p256dh && auth)) this.deps.vapidKeys(null);
    const errors: string[] = [];
    const outcomes = await Promise.all(places.map((place) => this.sendTo(place, message, { isWanted: () => this.has(place) }).catch((err: unknown) => {
      errors.push(this.wordsOf(err));
      return undefined;
    })));
    const reached = places.filter((_, at) => outcomes[at] === 'arrived');
    if (reached.length > 0) {
      for (const { id } of reached) this.later.keep(() => this.goOnAt(id));
      this.later.keep(() => this.tryDue());
    }
    if (reached.length === 0 && errors[0] !== undefined) throw new Error(errors[0]);
    return { sent: reached.length };
  }

  /** Tells the device, and tries again what does not get through. Gives back the number of places it is on its way to. */
  notify(notice: Notice): number {
    const { deviceId, title, body, data, about, scopes } = notice;
    const places = this.ending.signal.aborted ? [] : this.placesOf(deviceId);
    if (places.length === 0) return 0;
    const id = randomUUID().replaceAll('-', '');
    const now = this.deps.now();
    const rows = places.map((place): WaitingRow => ({
      id,
      subscription_id: place.id,
      device_id: deviceId,
      title: title.trim(),
      body,
      data_json: data ? JSON.stringify(data) : null,
      about,
      scopes_json: JSON.stringify(scopes),
      created_at: now,
      not_before: this.quietUntil.get(place.id) ?? 0,
      attempts: 0,
      last_error: null,
      is_told: 0,
    }));
    // The device is told also while nothing can be stored here.
    this.unstored.add(id);
    this.later.keep(() => {
      this.db.transaction(() => {
        this.db.query('DELETE FROM mod_waiting_pushes WHERE device_id = ? AND about = ?').run(deviceId, about);
        const insert = this.db.query(`INSERT INTO mod_waiting_pushes
          (id, subscription_id, device_id, title, body, data_json, about, scopes_json, created_at, not_before) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const row of rows) {
          insert.run(id, row.subscription_id, deviceId, row.title, body, row.data_json, about, row.scopes_json, now, row.not_before);
        }
      })();
      this.unstored.delete(id);
    });
    for (const row of rows) if (row.not_before <= now) void this.tryOne(row);
    this.later.keep(() => this.wakeLater());
    return places.length;
  }

  private placesOf(deviceId: string): readonly Place[] {
    if (!this.scopesOf(deviceId)) return [];
    return this.db.query<Place, [string]>(`${PLACES} WHERE device_id = ?`).all(deviceId);
  }

  /** What waits for the `former` addresses of the device goes to the place that they are replaced by. */
  replacePlaces(deviceId: string, former: readonly string[], byId: string): void {
    this.db.transaction(() => {
      for (const address of former) {
        const ended = this.db.query<{ id: string }, [string, string]>('DELETE FROM mod_push_subscriptions WHERE device_id = ? AND endpoint = ? RETURNING id').all(deviceId, address);
        for (const { id } of ended) {
          this.db.query('UPDATE OR IGNORE mod_waiting_pushes SET subscription_id = ?, not_before = 0 WHERE subscription_id = ?').run(byId, id);
          this.db.query('DELETE FROM mod_waiting_pushes WHERE subscription_id = ?').run(id);
          this.leave(id);
        }
      }
    })();
    this.tryDue();
  }

  private has({ id, device_id }: Place): boolean {
    return this.scopesOf(device_id) !== undefined
      && this.db.query('SELECT 1 FROM mod_push_subscriptions WHERE id = ? AND device_id = ?').get(id, device_id) !== null;
  }

  /** Undefined for a device that is not paired any more. */
  private scopesOf(deviceId: string): readonly string[] | undefined {
    const row = this.db.query<{ scopes_json: string }, [string]>('SELECT scopes_json FROM mod_paired_devices WHERE id = ? AND revoked_at IS NULL').get(deviceId);
    return row ? JSON.parse(row.scopes_json) as string[] : undefined;
  }

  private rowOf(id: string, placeId: string): WaitingRow | null {
    return this.db.query<WaitingRow, [string, string]>('SELECT * FROM mod_waiting_pushes WHERE id = ? AND subscription_id = ?').get(id, placeId);
  }

  private drop({ id, subscription_id }: WaitingRow): void {
    this.db.query('DELETE FROM mod_waiting_pushes WHERE id = ? AND subscription_id = ?').run(id, subscription_id);
  }

  private wordsOf(err: unknown): string {
    return redactLocalText(err instanceof Error ? err.message : String(err), this.deps.extraSecrets());
  }

  /** Throws a `PushLaterError` when it may arrive later, and any other error when it never will. */
  private async sendTo(place: Place, { title, body, data }: PushMessage, delivery: PushDelivery): Promise<Outcome> {
    const { dnsLookupFn, requestFn, dispatcher, secrets } = this.deps;
    if (!this.has(place)) return 'unwanted';
    const message = { title: title.trim(), body, ...(data ? { data } : {}) };
    const options: PushDelivery = { dnsLookupFn, requestFn, extraSecrets: this.deps.extraSecrets(), stop: this.ending.signal, ...delivery };
    const { platform, device_token: deviceToken, topic } = place;
    if (isPushPlatform(platform ?? undefined) && platform !== 'webpush') {
      if (!deviceToken) throw new Error(NO_MORE_THERE);
      const input = { ...message, ...options, deviceToken, secrets };
      const isApple = platform === 'apns';
      const result = await (isApple ? dispatchApnsNotification({ ...input, ...(topic ? { topic } : {}) }) : dispatchFcmNotification(input));
      if (!result) return 'unwanted';
      if (result.deadToken) return this.forget(place);
      if (!result.delivered) throw new Error(whyRefused(isApple ? 'Apple' : 'Firebase', { status: result.status, words: result.reason }));
      return 'arrived';
    }
    const endpoint = validatePushEndpoint(place.endpoint);
    if (dispatcher) return (await dispatcher(endpoint, message)).delivered ? 'arrived' : 'unwanted';
    const { host, origin } = new URL(endpoint);
    const payload = JSON.stringify({ ...message, ...(options.id ? { id: options.id } : {}) });
    const ttl = String(lastsSeconds(options));
    let answer: Awaited<ReturnType<typeof askPushService>>;
    if (place.p256dh && place.auth) {
      const vapid = this.deps.vapidKeys(place.vapid_key);
      if (!vapid) throw new Error(NO_MORE_THERE);
      const { ciphertext } = encryptWebPushPayload({ plaintext: payload, clientPublicKeyBase64Url: place.p256dh, authSecretBase64Url: place.auth });
      const ownSubject = process.env['GOODVIBES_VAPID_SUBJECT']?.trim();
      const { jwt } = signVapidJwt({
        audience: origin,
        subject: ownSubject && isValidVapidSubject(ownSubject) ? ownSubject : DEFAULT_VAPID_SUBJECT,
        privateKeyPem: vapid.privateKeyPem,
      });
      answer = await askPushService(endpoint, {
        'content-type': 'application/octet-stream',
        'content-encoding': 'aes128gcm',
        ttl,
        urgency: 'normal',
        // One that comes again while the first is still on its way to the device takes its place.
        ...(options.id ? { topic: options.id } : {}),
        authorization: `vapid t=${jwt}, k=${vapid.publicKeyBase64Url}`,
      }, new Uint8Array(ciphertext), options);
    } else {
      answer = await askPushService(endpoint, { 'content-type': 'application/json', ttl }, payload, options);
    }
    if (!answer) return 'unwanted';
    if (answer.isTaken) return 'arrived';
    if (answer.status === 404 || answer.status === 410) return this.forget(place);
    throw new Error(whyRefused(host, answer));
  }

  private forget({ id }: Place): 'gone' {
    this.later.keep(() => {
      this.db.query('DELETE FROM mod_push_subscriptions WHERE id = ?').run(id);
      this.leave(id);
      this.deps.onPlacesChanged();
    });
    return 'gone';
  }

  private leave(placeId: string): void {
    this.holdups.delete(placeId);
    this.quietUntil.delete(placeId);
    this.lastAnswers.delete(placeId);
  }

  /** Asked before every try but the first. */
  private isWorthIt(row: WaitingRow): boolean {
    const scopes = JSON.parse(row.scopes_json) as string[];
    const has = this.scopesOf(row.device_id);
    if (!has || (scopes.length > 0 && !scopes.some((scope) => has.includes(scope)))) return false;
    return this.deps.isStillSo?.({ about: row.about, createdAt: row.created_at }) ?? true;
  }

  private async tryOne(row: WaitingRow): Promise<void> {
    const key = keyOf(row);
    if (this.underWay.has(key)) return;
    this.underWay.add(key);
    this.settle(row, await this.bring(row));
    this.later.keep(() => this.tryDue());
  }

  /** Stores what has become of one. Until that is done it counts as under way, so that the device isn't told the same once more. */
  private settle(row: WaitingRow, steps: ReadonlyArray<() => void>): void {
    const key = keyOf(row);
    this.underWay.add(key);
    for (const step of steps) this.later.keep(step);
    this.later.keep(() => { this.underWay.delete(key); });
  }

  /** One try. Gives back what there is to store about how that went. */
  private async bring(row: WaitingRow): Promise<ReadonlyArray<() => void>> {
    const { id, subscription_id: placeId, device_id: deviceId } = row;
    try {
      const place = this.db.query<Place, [string]>(`${PLACES} WHERE id = ?`).get(placeId);
      if (!place) return [() => this.drop(row)];
      const outcome = await this.sendTo(place, { title: row.title, body: row.body, data: row.data_json ? JSON.parse(row.data_json) as PushMessage['data'] : undefined }, {
        id,
        lastsMs: row.created_at + PUSH_LASTS_MS - this.deps.now(),
        isWanted: () => this.has(place) && (this.unstored.has(id) || this.rowOf(id, placeId) !== null),
      });
      if (outcome === 'arrived') {
        return [
          () => this.drop(row),
          () => { this.db.query('UPDATE mod_waiting_pushes SET is_told = 1 WHERE id = ? AND device_id = ?').run(id, deviceId); },
          () => this.goOnAt(placeId),
          () => this.noteAnswer(row, true),
          () => this.deps.onArrived?.({ about: row.about }),
        ];
      }
      if (outcome === 'unwanted') return [() => this.drop(row)];
      // Another place of the device may have refused it before.
      return this.endAt(row, row.attempts + 1, (reason) => (this.placesOf(deviceId).length === 0 ? NO_MORE_THERE : reason));
    } catch (err) {
      const reason = this.wordsOf(err);
      if (err instanceof PushLaterError) return [this.holdUp(row, err, reason)];
      if (isStorageError(err)) return [this.holdUp(row, { isAway: false }, reason)];
      return [() => this.noteAnswer(row, false), ...this.endAt(row, row.attempts + 1, () => reason)];
    }
  }

  /**
   * It is not tried at this place again. It is reported, with what `why` makes of the last reason known, when no other place of
   * the device has it or still waits for it.
   */
  private endAt(row: WaitingRow, attempts: number, why: (lastError: string | null) => string | null): ReadonlyArray<() => void> {
    const { id, subscription_id: placeId } = row;
    let reason: string | null = null;
    return [
      () => {
        const now = this.rowOf(id, placeId);
        if (now?.is_told) return;
        const wordsHere = why(now?.last_error ?? null);
        const { changes } = this.db.query('UPDATE mod_waiting_pushes SET last_error = COALESCE(last_error, ?) WHERE id = ? AND subscription_id <> ?').run(wordsHere, id, placeId);
        if (changes === 0) reason = wordsHere;
      },
      () => this.drop(row),
      () => { if (reason !== null) this.giveUp(row, reason, attempts); },
    ];
  }

  /**
   * A place that refuses what another one of the same device has just got from the same service is a former one of its browser.
   * It would refuse everything from now on, so it is forgotten.
   */
  private noteAnswer({ id, subscription_id: placeId, device_id: deviceId }: WaitingRow, isTaken: boolean): void {
    this.lastAnswers.set(placeId, { id, isTaken });
    const asked = this.placesOf(deviceId).flatMap((place) => {
      const last = this.lastAnswers.get(place.id);
      const { protocol, host } = new URL(place.endpoint);
      return last?.id === id ? [{ place, service: `${protocol}//${host}`, isTaken: last.isTaken }] : [];
    });
    for (const refusing of asked) {
      if (!refusing.isTaken && asked.some((other) => other.isTaken && other.service === refusing.service)) this.forget(refusing.place);
    }
  }

  /** Something got through there, so what waits for it is due. */
  private goOnAt(placeId: string): void {
    this.holdups.delete(placeId);
    this.quietUntil.delete(placeId);
    this.db.query('UPDATE mod_waiting_pushes SET not_before = 0 WHERE subscription_id = ?').run(placeId);
  }

  /** The next try at a place that could not be told now. The others for it wait along. Gives back how that is stored. */
  private holdUp(row: WaitingRow, err: Pick<PushLaterError, 'isAway' | 'waitMs'>, reason: string): () => void {
    const { id, subscription_id: placeId } = row;
    const now = this.deps.now();
    const before = this.holdups.get(placeId);
    // A new one that failed meanwhile says nothing about how long it has been so.
    const count = before && before.until > now ? before.count : (before?.count ?? 0) + 1;
    const pause = PAUSES_MS[Math.min(count, PAUSES_MS.length) - 1]!;
    const until = now + Math.max(err.waitMs ?? 0, err.isAway ? Math.min(pause, AWAY_PAUSE_MS) : pause);
    this.holdups.set(placeId, { count, until });
    if (err.waitMs !== undefined) this.quietUntil.set(placeId, until);
    return this.db.transaction(() => {
      this.db.query('UPDATE mod_waiting_pushes SET not_before = ?, last_error = ? WHERE subscription_id = ?').run(until, reason, placeId);
      this.db.query('UPDATE mod_waiting_pushes SET attempts = attempts + 1 WHERE id = ? AND subscription_id = ?').run(id, placeId);
    });
  }

  private giveUp(row: WaitingRow, reason: string, attempts: number): void {
    const name = this.db.query<{ name: string }, [string]>('SELECT name FROM mod_paired_devices WHERE id = ?').get(row.device_id)?.name;
    if (name === undefined) return;
    this.deps.onUndelivered?.({
      deviceId: row.device_id,
      deviceName: name,
      title: row.title,
      body: row.body,
      ...(row.data_json ? { data: JSON.parse(row.data_json) as Record<string, unknown> } : {}),
      about: row.about,
      scopes: JSON.parse(row.scopes_json) as string[],
      attempts,
      reason,
    });
  }

  /** Tries what is due, one at a time where the last one did not get through. */
  private tryDue(): void {
    if (!this.isResumed || this.ending.signal.aborted || this.tryAllDue()) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tryDue(), NEXT_TRY_MS);
    unrefTimer(this.timer);
  }

  private readonly tryAllDue = regularJob('Bringing notifications to your devices', () => {
    const now = this.deps.now();
    const due = this.db.query<WaitingRow, [number]>('SELECT * FROM mod_waiting_pushes WHERE not_before <= ? ORDER BY created_at, rowid').all(now);
    const isBusy = (placeId: string): boolean => [...this.underWay].some((key) => key.endsWith(`\0${placeId}`));
    for (const row of due) {
      const { subscription_id: placeId } = row;
      if (this.underWay.has(keyOf(row))) continue;
      if (now - row.created_at >= PUSH_LASTS_MS) {
        this.settle(row, this.endAt(row, row.attempts, (reason) => reason));
        continue;
      }
      if (this.holdups.has(placeId) && isBusy(placeId)) continue;
      if (this.isWorthIt(row)) void this.tryOne(row);
      else this.settle(row, [() => this.drop(row)]);
    }
    this.wakeLater();
  });

  /** What is due already waits for one that is under way, and goes on when that has ended. */
  private wakeLater(): void {
    clearTimeout(this.timer);
    if (!this.isResumed || this.ending.signal.aborted) return;
    const now = this.deps.now();
    const next = this.db.query<{ at: number | null }, [number]>('SELECT MIN(not_before) AS at FROM mod_waiting_pushes WHERE not_before > ?').get(now)?.at;
    if (next === null || next === undefined) return;
    this.timer = setTimeout(() => this.tryDue(), Math.min(next - now, MAX_TIMER_MS));
    unrefTimer(this.timer);
  }
}
