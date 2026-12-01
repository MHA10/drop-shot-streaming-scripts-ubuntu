import {
  createClient,
  SupabaseClient,
  RealtimeChannel,
} from "@supabase/supabase-js";

/**
 * Supabase Client Singleton
 * Manages the connection to Supabase and provides real-time subscription capabilities
 *
 * ── SUBSCRIPTIONS NEVER GIVE UP WHILE WANTED (2026-11-30) ──
 * The live scoreboard on a stream comes from one realtime subscription per
 * court. Until 1.0.48 a subscription gave up for good after 10 failed tries
 * (about 3 minutes): on 29 Nov 2026 at Hello Padel it timed out 10 times at
 * 18:56 and that stream showed no score for the 33 minutes it ran (Hassan:
 * "the scoreboard was sending heart beat and score, but it was never shown on
 * the stream"). Now:
 * - it keeps retrying, every 30 s once the backoff tops out, for as long as the
 *   channel is wanted, and says loudly once that the stream has no live score;
 * - unsubscribe() cancels a waiting retry, so a stopped stream's channel never
 *   comes back on its own;
 * - status messages from a channel that has since been replaced are ignored:
 *   a late CHANNEL_ERROR from the old one must not tear down the new one;
 * - a channel the SERVER closes is retried too (it used to stay closed for good);
 * - while the socket is offline, retries only wait (no new channels pile up in
 *   realtime-js's send queue); realtime-js rejoins the existing channel itself;
 * - a successful subscribe, including realtime-js's own rejoin, clears any
 *   waiting retry and starts the backoff again at 1 s;
 * - onSubscribed runs on every successful (re)subscribe, so the caller can read
 *   the current row and catch up on what changed while it was disconnected.
 */
export class SupabaseService {
  private static instance: SupabaseService;
  private client: SupabaseClient | null = null;
  private channels: Map<string, RealtimeChannel> = new Map();
  /** Channels someone asked for and has not unsubscribed from (retries stop otherwise). */
  private wanted: Set<string> = new Set();
  /** The one waiting retry per channel. */
  private retryTimers: Map<string, NodeJS.Timeout> = new Map();
  private enabled: boolean;

  private constructor(url: string, anonKey: string, enabled: boolean) {
    this.enabled = enabled;

    if (!this.enabled) {
      console.log("⚠️  Supabase is disabled via configuration");
      return;
    }

    if (!url || !anonKey) {
      console.warn(
        "⚠️  Supabase URL and ANON_KEY are required. Supabase features will be disabled."
      );
      this.enabled = false;
      return;
    }

    // Initialize Supabase client
    this.client = createClient(url, anonKey, {
      realtime: {
        params: {
          eventsPerSecond: 10, // Rate limiting for real-time events
        },
      },
    });

    console.log("✅ Supabase client initialized");
  }

  /**
   * Initialize singleton instance
   */
  public static initialize(
    url: string,
    anonKey: string,
    enabled: boolean
  ): void {
    if (!SupabaseService.instance) {
      SupabaseService.instance = new SupabaseService(url, anonKey, enabled);
    }
  }

  /**
   * Get singleton instance
   */
  public static getInstance(): SupabaseService {
    if (!SupabaseService.instance) {
      throw new Error(
        "SupabaseService must be initialized before use. Call initialize() first."
      );
    }
    return SupabaseService.instance;
  }

  /**
   * Check if Supabase is enabled and ready
   */
  public isEnabled(): boolean {
    return this.enabled && this.client !== null;
  }

  /**
   * Get the Supabase client
   */
  public getClient(): SupabaseClient {
    if (!this.client) {
      throw new Error("Supabase client is not initialized");
    }
    return this.client;
  }

  /**
   * Subscribe to real-time changes on a table
   * @param channelName - Unique name for this channel
   * @param tableName - Name of the table to listen to
   * @param callback - Function to call when changes occur
   * @param event - Type of event to listen for ('INSERT', 'UPDATE', 'DELETE', or '*' for all)
   * @param schema - Database schema (default: 'public')
   * @param retryCount - Current retry attempt (internal use)
   */
  /**
   * Subscribe to real-time changes on a table
   * @param channelName - Unique name for this channel
   * @param tableName - Name of the table to listen to
   * @param callback - Function to call when changes occur
   * @param event - Type of event to listen for ('INSERT', 'UPDATE', 'DELETE', or '*' for all)
   * @param schema - Database schema (default: 'public')
   * @param filter - Optional filter string (e.g., 'some_column=eq.some_value')
   * @param retryCount - Current retry attempt (internal use)
   * @param onSubscribed - Called after every successful (re)subscribe
   */
  public subscribeToTable(
    channelName: string,
    tableName: string,
    callback: (payload: any) => void,
    event: "INSERT" | "UPDATE" | "DELETE" | "*" = "*",
    schema: string = "public",
    filter?: string,
    retryCount: number = 0,
    onSubscribed?: () => void
  ): RealtimeChannel | null {
    if (!this.isEnabled()) {
      console.warn("⚠️  Supabase is not enabled. Cannot subscribe to table.");
      return null;
    }

    if (retryCount === 0) {
      this.wanted.add(channelName);
    } else if (!this.wanted.has(channelName)) {
      return null; // unsubscribed while this retry was waiting
    }
    this.clearRetry(channelName);

    // After this many tries the stream is told loudly that it has no live score;
    // the tries go on (see the class doc).
    const LOUD_AFTER = 10;
    const BASE_RETRY_DELAY = 1000; // 1 second
    // Tries since the last successful subscribe. A success resets it, so a later
    // drop starts again at 1 s instead of waiting 30 s (review 2026-11-30).
    let attempt = retryCount;
    // Waits while the socket is offline: they lengthen the delay like a try, but
    // are not tries, so a network outage never reads as "still not subscribed
    // after 10 tries" (CodeRabbit review 2026-11-30: ~2.5 min offline did).
    let offlineWaits = 0;

    // Check if channel already exists
    const oldChannel = this.channels.get(channelName);
    if (oldChannel) {
      if (retryCount === 0) {
        console.warn(
          `⚠️  Channel '${channelName}' already exists. Unsubscribing old channel first.`
        );
      }
      // Map entry FIRST: removeChannel fires the old channel's CLOSED at once, and
      // it must already count as replaced, or it would schedule a retry of its own.
      this.channels.delete(channelName);
      this.client!.removeChannel(oldChannel).catch((err) =>
        console.error("Error removing old channel:", err)
      );
    }

    if (retryCount === 0) {
      console.log(`🔧 Setting up channel: ${channelName}`);
      console.log(`   Table: ${schema}.${tableName}`);
      console.log(`   Event: ${event}`);
      if (filter) {
        console.log(`   Filter: ${filter}`);
      }
    } else {
      console.log(
        `🔄 Retrying subscription for channel: ${channelName} (attempt ${retryCount})`
      );
    }

    const scheduleRetry = (why: string, afterTry = true) => {
      // one waiting retry per channel, and none for a channel no longer wanted
      if (!this.wanted.has(channelName) || this.retryTimers.has(channelName)) return;
      if (afterTry && attempt + 1 === LOUD_AFTER) {
        console.error(
          `❌ Channel ${channelName} still not subscribed after ${LOUD_AFTER} tries: no live score on this stream until it is. Retrying every 30 s.`
        );
      }

      const delay = Math.min(
        BASE_RETRY_DELAY * Math.pow(2, Math.min(attempt + offlineWaits, 15)),
        30000 // Max 30 seconds delay
      );

      console.log(`⏳ ${why}: retrying in ${delay}ms...`);
      const timer = setTimeout(() => {
        this.retryTimers.delete(channelName);
        try {
          // While the socket is down, a new channel would only add a join (and the
          // old one a leave) to realtime-js's unlimited send queue, all sent in one
          // burst when the network returns, from every box at once after an outage
          // (review 2026-11-30: 478 messages after an hour with 2 courts). Wait
          // instead, and ask the socket to reconnect: realtime-js shuts it down on
          // purpose when its last channel is removed (another court's stream
          // stopping) and then never reconnects by itself (review 2026-11-30).
          // connect() does nothing when it is already connected or connecting, and
          // queues nothing. Once connected, the existing channel rejoins, or the
          // next try builds a new one.
          if (!this.socketConnected()) {
            this.reconnectSocket();
            offlineWaits++;
            scheduleRetry("still offline", false);
            return;
          }
          this.subscribeToTable(
            channelName,
            tableName,
            callback,
            event,
            schema,
            filter,
            attempt + 1,
            onSubscribed
          );
        } catch (e) {
          // a retry that throws must not reach the process, and must not stop the retries
          console.error(`❌ Retry for ${channelName} failed:`, e);
          attempt++;
          scheduleRetry("retry failed");
        }
      }, delay);
      timer.unref?.();
      this.retryTimers.set(channelName, timer);
    };

    // Create new channel
    const channel = this.client!.channel(channelName).on(
      "postgres_changes" as any,
      { event, schema, table: tableName, filter },
      (payload: any) => {
        console.log(`\n📡 [${channelName}] ===== CHANGE RECEIVED =====`);
        console.log(`   Timestamp: ${new Date().toISOString()}`);
        console.log(`   Event Type: ${payload.eventType}`);
        console.log(`   Table: ${payload.table}`);
        console.log(`   Schema: ${payload.schema}`);
        console.log(`========================================\n`);
        callback(payload);
      }
    );
    // Stored BEFORE subscribing, so the "is this still the current channel" check
    // below holds even if a status arrives at once.
    this.channels.set(channelName, channel);
    channel.subscribe((status, err) => {
      // A channel that has since been replaced (a retry made a new one, or it was
      // unsubscribed) must not act any more: its late CHANNEL_ERROR or CLOSED
      // would otherwise tear down or re-create the current one.
      if (this.channels.get(channelName) !== channel) return;
      console.log(`\n📊 [${channelName}] Subscription status changed: ${status}`);

      if (status === "SUBSCRIBED") {
        // realtime-js may have rejoined this channel by itself after a network drop:
        // a retry still waiting must not tear that healthy channel down.
        this.clearRetry(channelName);
        const tries = attempt;
        attempt = 0;
        offlineWaits = 0; // or a later drop would start at the outage's long delay
        console.log(`✅ Successfully subscribed to channel: ${channelName}${tries ? ` (after ${tries} retries)` : ""}`);
        try {
          onSubscribed?.();
        } catch (e) {
          console.error(`   onSubscribed failed for ${channelName}:`, e);
        }
        console.log(`   Listening for: ${event} events on ${schema}.${tableName}`);
        if (filter) {
          console.log(`   Applied Filter: ${filter}`);
        }
      } else if (status === "CHANNEL_ERROR") {
        console.error(`❌ Error subscribing to channel: ${channelName}`);
        if (err) {
          console.error(`   Error details:`, err);
        }
        scheduleRetry("channel error");
      } else if (status === "TIMED_OUT") {
        console.error(`⏱️  Subscription timed out for channel: ${channelName}`);
        scheduleRetry("timed out");
      } else if (status === "CLOSED") {
        // Closed by the server. Without a retry this court's score would stop for
        // good while isChannelActive() still said yes (review 2026-11-30).
        // Our own removals take the map entry first, so their CLOSED stops at the
        // check above, with one exception that needs this retry: a new subscribe
        // for the same court made while our removal is still in flight (a stream
        // stop and start overlapping) gets the SAME closing channel back, because
        // realtime-js 2.90.1's client.channel() reuses a channel by name until it
        // is fully removed, and subscribe() on it does not join. Its CLOSED lands
        // here, and the retry builds a fresh channel for the new stream.
        console.log(`🔌 Channel closed: ${channelName}`);
        scheduleRetry("closed by the server");
      } else {
        console.log(`📊 Channel status: ${status}`);
      }
    });

    return channel;
  }

  /** Is the realtime socket connected? Unknown counts as yes (the old behaviour). */
  private socketConnected(): boolean {
    try {
      const rt = (this.client as any)?.realtime;
      return typeof rt?.isConnected === "function" ? Boolean(rt.isConnected()) : true;
    } catch {
      return true;
    }
  }

  private reconnectSocket(): void {
    try {
      const rt = (this.client as any)?.realtime;
      if (typeof rt?.connect === "function") rt.connect();
    } catch (e) {
      console.error("❌ Reconnecting the realtime socket failed:", e);
    }
  }

  private clearRetry(channelName: string): void {
    const waiting = this.retryTimers.get(channelName);
    if (waiting) {
      clearTimeout(waiting);
      this.retryTimers.delete(channelName);
    }
  }

  /**
   * Unsubscribe from a channel
   * @param channelName - Name of the channel to unsubscribe from
   */
  public async unsubscribe(channelName: string): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    this.wanted.delete(channelName);
    this.clearRetry(channelName);

    const channel = this.channels.get(channelName);
    if (channel) {
      // map entry first, so the CLOSED this fires is not taken for a server close
      this.channels.delete(channelName);
      await this.client!.removeChannel(channel);
      console.log(`🔌 Unsubscribed from channel: ${channelName}`);
    } else {
      console.warn(`⚠️  Channel '${channelName}' not found`);
    }
  }

  /**
   * Unsubscribe from all channels
   */
  public async unsubscribeAll(): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }

    this.wanted.clear();
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.retryTimers.clear();
    console.log(`🔌 Unsubscribing from ${this.channels.size} channels...`);
    this.channels.clear(); // first, so the CLOSED statuses this fires are ignored
    await this.client!.removeAllChannels();
    console.log("✅ All channels unsubscribed");
  }

  /**
   * Get all active channel names
   */
  public getActiveChannels(): string[] {
    return Array.from(this.channels.keys());
  }

  /**
   * Check if a channel is active
   */
  public isChannelActive(channelName: string): boolean {
    return this.channels.has(channelName);
  }
}
