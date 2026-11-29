const WebSocket = require('ws');
const express = require('express');
const axios = require('axios');
const path = require('path');
const fs = require('fs');

// Configuration
const config = {
  joystick: {
    clientId: process.env.JOYSTICK_CLIENT_ID,
    clientSecret: process.env.JOYSTICK_CLIENT_SECRET,
    redirectUri: process.env.JOYSTICK_REDIRECT_URI || 'http://localhost:3000/oauth/callback',
    apiHost: process.env.JOYSTICK_API_HOST || 'https://joystick.tv',
    wsUrl: process.env.JOYSTICK_WS_URL || 'wss://api.joystick.tv/cable'
  },
  streamerbot: {
    host: process.env.STREAMERBOT_HOST || 'localhost',
    port: process.env.STREAMERBOT_PORT || '8080'
  },
  server: {
    port: process.env.SERVER_PORT || 3000
  },
  logLevel: process.env.LOG_LEVEL || 'info',
  tokenFile: '/data/joystick_tokens.json'
};

// Token management
class TokenManager {
  constructor() {
    this.tokens = this.loadTokens();
  }

  loadTokens() {
    try {
      if (fs.existsSync(config.tokenFile)) {
        const data = fs.readFileSync(config.tokenFile, 'utf8');
        return JSON.parse(data);
      }
    } catch (error) {
      logger.error(`Failed to load tokens: ${error.message}`);
    }
    return {};
  }

  saveTokens() {
    try {
      fs.writeFileSync(config.tokenFile, JSON.stringify(this.tokens, null, 2));
      logger.debug('Tokens saved successfully');
    } catch (error) {
      logger.error(`Failed to save tokens: ${error.message}`);
    }
  }

  setToken(channelId, accessToken, refreshToken, expiresIn) {
    this.tokens[channelId] = {
      accessToken,
      refreshToken,
      expiresAt: Date.now() + (expiresIn * 1000)
    };
    this.saveTokens();
  }

  getToken(channelId) {
    return this.tokens[channelId];
  }

  hasToken(channelId) {
    return !!this.tokens[channelId];
  }

  isTokenExpired(channelId) {
    const token = this.tokens[channelId];
    if (!token) return true;
    return Date.now() >= token.expiresAt;
  }

  async refreshToken(channelId) {
    const token = this.tokens[channelId];
    if (!token || !token.refreshToken) {
      logger.error('No refresh token available');
      return false;
    }

    try {
      logger.info('Refreshing access token...');
      
      const basicAuth = Buffer.from(`${config.joystick.clientId}:${config.joystick.clientSecret}`).toString('base64');
      const params = new URLSearchParams();
      params.append('grant_type', 'refresh_token');
      params.append('refresh_token', token.refreshToken);

      const response = await axios.post(
        'https://api.joystick.tv/api/oauth/token',
        params.toString(),
        {
          headers: {
            'Authorization': `Basic ${basicAuth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            'Accept': 'application/json'
          }
        }
      );

      this.setToken(channelId, response.data.access_token, response.data.refresh_token, response.data.expires_in);
      logger.info('Access token refreshed successfully');
      return true;
    } catch (error) {
      logger.error(`Failed to refresh token: ${error.message}`);
      if (error.response) {
        logger.error(`Server response: ${error.response.status} - ${JSON.stringify(error.response.data)}`);
      }
      return false;
    }
  }
}

const tokenManager = new TokenManager();

// Logger
const logger = {
  debug: (msg) => config.logLevel === 'debug' && console.log(`[DEBUG] ${msg}`),
  info: (msg) => console.log(`[INFO] ${msg}`),
  warn: (msg) => console.warn(`[WARN] ${msg}`),
  error: (msg) => console.error(`[ERROR] ${msg}`)
};

// Joystick.TV WebSocket Client
// Stores last 3 raw v2 messages per event type for debug panel
const recentEvents = {};
function recordRawEvent(type, msg) {
  if (!recentEvents[type]) recentEvents[type] = [];
  recentEvents[type].unshift({ receivedAt: new Date().toISOString(), payload: msg });
  if (recentEvents[type].length > 3) recentEvents[type].length = 3;
}

class JoystickClient {
  constructor() {
    this.ws = null;
    this.reconnectDelay = 5000;
    this.maxReconnectDelay = 60000;
    this.currentReconnectDelay = this.reconnectDelay;
    this.shouldReconnect = true;
    this.connectedChannels = new Map();
  }

  async connect() {
    if (!config.joystick.clientId || !config.joystick.clientSecret) {
      logger.warn('Joystick.TV credentials not configured');
      logger.warn('Visit http://localhost:3000/setup to complete OAuth setup');
      return;
    }

    let accessToken;
    try {
      accessToken = await getAccessToken();
    } catch (e) {
      logger.warn('No valid access token — visit /setup to authorise');
      return;
    }

    const url = `${config.joystick.wsUrl}?token=${accessToken}`;

    logger.info('Connecting to Joystick.TV...');
    logger.debug(`WebSocket URL: ${config.joystick.wsUrl}`);
    
    try {
      this.ws = new WebSocket(url, ['actioncable-v1-json']);
    } catch (error) {
      logger.error(`Failed to create WebSocket: ${error.message}`);
      this.scheduleReconnect();
      return;
    }

    this.ws.on('open', () => {
      logger.info('WebSocket connected to Joystick.TV');
      this.currentReconnectDelay = this.reconnectDelay;

      // Subscribe using v2 event envelope for structured data payloads
      const subscribeMessage = {
        command: 'subscribe',
        identifier: JSON.stringify({
          channel: 'GatewayChannel',
          event_version: 'v2'
        })
      };

      this.ws.send(JSON.stringify(subscribeMessage));
      logger.info('Sent subscription request for GatewayChannel (v2)');
    });

    this.ws.on('message', (data) => {
      try {
        const message = JSON.parse(data.toString());
        logger.debug(`Received: ${JSON.stringify(message)}`);
        this.handleMessage(message);
      } catch (error) {
        logger.error(`Failed to parse message: ${error.message}`);
      }
    });

    this.ws.on('error', (error) => {
      logger.error(`WebSocket error: ${error.message}`);
    });

    this.ws.on('close', (code, reason) => {
      logger.warn(`Disconnected from Joystick.TV (Code: ${code})`);
      if (reason) {
        logger.warn(`Reason: ${reason.toString()}`);
      }
      if (this.shouldReconnect) {
        this.scheduleReconnect();
      }
    });
  }

  handleMessage(message) {
    if (message.type === 'welcome') {
      logger.info('✓ Received welcome from Joystick.TV');
      return;
    }

    if (message.type === 'ping') {
      return;
    }

    if (message.type === 'confirm_subscription') {
      logger.info('✓ Successfully subscribed to GatewayChannel');
      // Pre-seed connectedChannels from stored tokens so sendChatMessage works
      // before any event arrives carrying a channel_id
      const knownChannels = Object.keys(tokenManager.tokens);
      for (const ch of knownChannels) {
        if (!this.connectedChannels.has(ch)) {
          this.connectedChannels.set(ch, true);
          logger.info(`Pre-seeded channel from token store: ${ch}`);
        }
      }
      return;
    }

    if (message.type === 'reject_subscription') {
      logger.error('✗ Subscription rejected by Joystick.TV');
      logger.error('This means authentication failed. Check your Client ID and Client Secret.');
      return;
    }

    // Action errors are returned as { "error": "..." } frames
    if (message.error) {
      const detail = typeof message.error === 'string' ? message.error : JSON.stringify(message.error);
      logger.error(`Gateway action failed: ${detail}`);
      return;
    }

    if (message.message) {
      const data = message.message;

      // v2 envelope: { v: 2, type: "new_message", channel_id: "...", occurred_at: "...", data: {} }
      // v1 envelope: { event: "ChatMessage", channelId: "...", createdAt: "...", ... }
      const isV2 = data.v === 2;

      const channelId = isV2 ? data.channel_id : data.channelId;

      if (channelId && !this.connectedChannels.has(channelId)) {
        this.connectedChannels.set(channelId, true);
        logger.info(`Now receiving events from channel: ${channelId}`);
      }

      if (isV2) {
        this.handleV2Event(data);
      } else {
        // Legacy v1 path
        const event = data.event;
        if (event === 'ChatMessage') {
          this.handleChatMessage(data);
        } else if (event === 'StreamEvent') {
          this.handleStreamEvent(data);
        } else if (event === 'UserPresence') {
          this.handleUserPresence(data);
        } else {
          logger.debug(`Unknown v1 event: ${event}`);
        }
      }
    }
  }

  handleV2Event(msg) {
    const type = msg.type;
    const channelId = msg.channel_id;
    const occurredAt = msg.occurred_at;
    const data = msg.data || {};

    recordRawEvent(type, msg);

    // Tags added to every v2 action
    const common = {
      eventId: msg.id || '',
      eventType: type,
      occurredAt: occurredAt || '',
      eventText: msg.text || ''
    };

    switch (type) {
      case 'new_message': {
        const badges = data.author?.badges || {};
        const args = {
          user: data.author?.username || 'Unknown',
          message: data.text || '',
          userId: data.author?.username || '',
          messageId: msg.id,
          channelId,
          nickname: data.author?.nickname || '',
          usernameColor: data.author?.color || '',
          isVerified: data.author?.verified || false,
          isMod: badges.mod || false,
          isSubscriber: badges.subscriber || false,
          isStreamer: badges.streamer || false,
          isStaff: badges.staff || false,
          isBot: badges.bot || false,
          isNew: badges.new || false,
          isHost: badges.host || false,
          subscriptionTier: data.subscription?.tier || data.subscription?.name || '',
          subscriptionMonths: data.subscription?.months || data.subscription?.how_long || 0,
          visibility: data.visibility || 'public',
          isHighlight: data.highlight || false,
          mentions: (data.mentions || []).join(','),
          emoteCount: (data.emotes || []).length,
          isEdited: data.edited || false,
          streamer: data.streamer?.username || '',
          platform: 'joystick'
        };
        logger.info(`Chat from ${args.user}: ${args.message}`);
        streamerBotClient.triggerEvent('JoystickTV_ChatMessage', { ...common, ...args });
        break;
      }

      case 'tipped': {
        const args = {
          user: data.who || 'Unknown',
          amount: data.how_much || 0,
          menuItem: data.tip_menu_item || '',
          channelId,
          platform: 'joystick'
        };
        logger.info(`Tip from ${args.user}: ${args.amount} tokens - ${args.menuItem}`);
        streamerBotClient.triggerEvent('JoystickTV_Tip', { ...common, ...args });
        break;
      }

      case 'wheel_spin_claimed': {
        const args = {
          user: data.who || 'Unknown',
          amount: data.how_much || 0,
          prize: data.prize || '',
          isSubSpin: data.sub_spin || false,
          channelId,
          platform: 'joystick'
        };
        logger.info(`Wheel spin by ${args.user}: won ${args.prize}${args.isSubSpin ? ' (sub spin)' : ''}`);
        streamerBotClient.triggerEvent('JoystickTV_WheelSpin', { ...common, ...args });
        break;
      }

      case 'followed': {
        const args = {
          user: data.who || 'Unknown',
          channelId,
          platform: 'joystick'
        };
        logger.info(`New follower: ${args.user}`);
        streamerBotClient.triggerEvent('JoystickTV_Follow', { ...common, ...args });
        break;
      }

      case 'started':
      case 'stream_started': {
        const args = { user: data.who || '', timestamp: occurredAt, channelId, platform: 'joystick' };
        logger.info(`Stream started (${args.user})`);
        streamerBotClient.triggerEvent('JoystickTV_StreamStarted', { ...common, ...args });
        break;
      }

      case 'ended':
      case 'stream_ended':
      case 'stream_ending': {
        const args = { user: data.who || '', timestamp: occurredAt, channelId, platform: 'joystick' };
        logger.info('Stream ended');
        streamerBotClient.triggerEvent('JoystickTV_StreamEnded', { ...common, ...args });
        break;
      }

      case 'resuming':
      case 'stream_resuming': {
        const args = { user: data.who || '', timestamp: occurredAt, channelId, platform: 'joystick' };
        logger.info('Stream resuming soon');
        streamerBotClient.triggerEvent('JoystickTV_StreamResuming', { ...common, ...args });
        break;
      }

      case 'subscribed': {
        const args = {
          user: data.who || 'Unknown',
          amount: data.how_much || 0,
          channelId,
          platform: 'joystick'
        };
        logger.info(`New subscriber: ${args.user} (${args.amount} tokens)`);
        streamerBotClient.triggerEvent('JoystickTV_Subscribe', { ...common, ...args });
        break;
      }

      case 'resubscribed': {
        const args = {
          user: data.who || 'Unknown',
          howLong: data.how_long || 0,
          amount: data.how_much || 0,
          channelId,
          platform: 'joystick'
        };
        logger.info(`Resubscribed: ${args.user} for ${args.howLong} months`);
        streamerBotClient.triggerEvent('JoystickTV_Resubscribed', { ...common, ...args });
        break;
      }

      case 'gifted_subscriptions': {
        const args = {
          user: data.who || 'Unknown',
          giftCount: data.how_much || 1,
          channelId,
          platform: 'joystick'
        };
        logger.info(`${args.user} gifted ${args.giftCount} subscription(s)`);
        streamerBotClient.triggerEvent('JoystickTV_GiftedSubs', { ...common, ...args });
        break;
      }

      case 'dropped_in':
      case 'stream_dropped_in': {
        const args = {
          streamer: data.who || 'Unknown',
          viewers: data.number_of_viewers || data.viewer_count || data.viewers || 0,
          text: msg.text || '',
          channelId,
          platform: 'joystick'
        };
        logger.info(`${args.streamer} dropped in with ${args.viewers} viewers`);
        streamerBotClient.triggerEvent('JoystickTV_DropIn', { ...common, ...args });
        break;
      }

      case 'milestone_completed': {
        const args = {
          user: data.who || 'Unknown',
          title: data.title || '',
          amount: data.amount || 0,
          channelId,
          platform: 'joystick'
        };
        logger.info(`Milestone completed: ${args.title} by ${args.user} (${args.amount})`);
        streamerBotClient.triggerEvent('JoystickTV_MilestoneCompleted', { ...common, ...args });
        break;
      }

      case 'device_connected': {
        const args = { timestamp: occurredAt, channelId, platform: 'joystick' };
        logger.info('Device connected');
        streamerBotClient.triggerEvent('JoystickTV_DeviceConnected', { ...common, ...args });
        break;
      }

      case 'tip_goal_met': {
        const args = {
          user: data.who || 'Unknown',
          amount: data.amount || 0,
          goalName: data.title || '',
          channelId,
          platform: 'joystick'
        };
        logger.info(`Tip goal met: "${args.goalName}" by ${args.user}`);
        streamerBotClient.triggerEvent('JoystickTV_TipGoalMet', { ...common, ...args });
        break;
      }

      case 'subscriber_only_started': {
        const args = { timestamp: occurredAt, channelId, platform: 'joystick' };
        logger.info('Subscriber only mode started');
        streamerBotClient.triggerEvent('JoystickTV_SubscriberOnlyStarted', { ...common, ...args });
        break;
      }

      case 'enter_stream': {
        const args = { user: data.username || 'Unknown', channelId, platform: 'joystick' };
        logger.debug(`User entered: ${args.user}`);
        streamerBotClient.triggerEvent('JoystickTV_UserEntered', { ...common, ...args });
        break;
      }

      case 'leave_stream': {
        const args = { user: data.username || 'Unknown', channelId, platform: 'joystick' };
        logger.debug(`User left: ${args.user}`);
        streamerBotClient.triggerEvent('JoystickTV_UserLeft', { ...common, ...args });
        break;
      }

      // Subathon events
      case 'subathon_started': {
        const args = {
          expiresAt: data.expires_at || '',
          startingDuration: data.starting_duration || 0,
          channelId,
          platform: 'joystick'
        };
        logger.info('Subathon started');
        streamerBotClient.triggerEvent('JoystickTV_SubathonStarted', { ...common, ...args });
        break;
      }

      case 'subathon_ended': {
        const args = {
          reason: data.reason || '',
          bankedSeconds: data.banked_seconds || 0,
          channelId,
          platform: 'joystick'
        };
        logger.info(`Subathon ended (${args.reason})`);
        streamerBotClient.triggerEvent('JoystickTV_SubathonEnded', { ...common, ...args });
        break;
      }

      case 'subathon_extended': {
        const args = {
          user: data.who || 'Unknown',
          seconds: data.seconds || 0,
          source: data.source || '',
          expiresAt: data.expires_at || '',
          channelId,
          platform: 'joystick'
        };
        logger.info(`Subathon extended by ${args.user}: +${args.seconds}s`);
        streamerBotClient.triggerEvent('JoystickTV_SubathonExtended', { ...common, ...args });
        break;
      }

      // PVP events
      case 'pvp_session_started': {
        const args = {
          user: data.who || 'Unknown',
          where: data.where || '',
          state: data.state || '',
          channelId,
          platform: 'joystick'
        };
        logger.info(`PVP started with ${args.user}`);
        streamerBotClient.triggerEvent('JoystickTV_PvpStarted', { ...common, ...args });
        break;
      }

      case 'pvp_session_ended': {
        const args = {
          user: data.who || 'Unknown',
          where: data.where || '',
          channelId,
          platform: 'joystick'
        };
        logger.info(`PVP ended with ${args.user}`);
        streamerBotClient.triggerEvent('JoystickTV_PvpEnded', { ...common, ...args });
        break;
      }

      case 'pvp_session_requested': {
        const args = {
          user: data.who || 'Unknown',
          where: data.where || '',
          expireAt: data.expireAt || '',
          channelId,
          platform: 'joystick'
        };
        logger.info(`PVP requested by ${args.user}`);
        streamerBotClient.triggerEvent('JoystickTV_PvpRequested', { ...common, ...args });
        break;
      }

      case 'pvp_session_expired': {
        const args = {
          user: data.who || 'Unknown',
          where: data.where || '',
          channelId,
          platform: 'joystick'
        };
        logger.info(`PVP request from ${args.user} expired`);
        streamerBotClient.triggerEvent('JoystickTV_PvpExpired', { ...common, ...args });
        break;
      }

      case 'pvp_session_extended': {
        const args = {
          howLong: data.how_long || 0,
          until: data.until || '',
          channelId,
          platform: 'joystick'
        };
        logger.info(`PVP extended by ${args.howLong} minutes`);
        streamerBotClient.triggerEvent('JoystickTV_PvpExtended', { ...common, ...args });
        break;
      }

      // Moderation events
      case 'user_muted': {
        const args = { user: data.who || 'Unknown', channelId, platform: 'joystick' };
        logger.info(`User muted: ${args.user}`);
        streamerBotClient.triggerEvent('JoystickTV_UserMuted', { ...common, ...args });
        break;
      }

      case 'user_unmuted': {
        const args = { user: data.who || 'Unknown', channelId, platform: 'joystick' };
        logger.info(`User unmuted: ${args.user}`);
        streamerBotClient.triggerEvent('JoystickTV_UserUnmuted', { ...common, ...args });
        break;
      }

      case 'chat_timer_started': {
        const args = {
          name: data.name || '',
          endsAt: data.endsAt || '',
          channelId,
          platform: 'joystick'
        };
        logger.info(`Chat timer started: ${args.name}`);
        streamerBotClient.triggerEvent('JoystickTV_ChatTimerStarted', { ...common, ...args });
        break;
      }

      case 'chat_timers_cleared': {
        const args = { user: data.who || 'Unknown', channelId, platform: 'joystick' };
        logger.info(`Chat timers cleared by ${args.user}`);
        streamerBotClient.triggerEvent('JoystickTV_ChatTimersCleared', { ...common, ...args });
        break;
      }

      // Tip goal management events
      case 'tip_goal_created': {
        const args = {
          title: data.title || '',
          amount: data.amount || 0,
          channelId,
          platform: 'joystick'
        };
        logger.info(`Tip goal created: "${args.title}" (${args.amount})`);
        streamerBotClient.triggerEvent('JoystickTV_TipGoalCreated', { ...common, ...args });
        break;
      }

      case 'tip_goal_deleted': {
        const args = {
          title: data.title || '',
          amount: data.amount || 0,
          channelId,
          platform: 'joystick'
        };
        logger.info(`Tip goal deleted: "${args.title}"`);
        streamerBotClient.triggerEvent('JoystickTV_TipGoalDeleted', { ...common, ...args });
        break;
      }

      case 'tip_goal_updated': {
        const args = {
          title: data.title || '',
          amount: data.amount || 0,
          channelId,
          platform: 'joystick'
        };
        logger.info(`Tip goal updated: "${args.title}" (${args.amount})`);
        streamerBotClient.triggerEvent('JoystickTV_TipGoalUpdated', { ...common, ...args });
        break;
      }

      case 'tip_goal_increased': {
        const args = {
          user: data.by_user || 'Unknown',
          amount: data.amount || 0,
          previous: data.previous || 0,
          current: data.current || 0,
          channelId,
          platform: 'joystick'
        };
        logger.info(`Tip goal increased by ${args.user}: ${args.previous} → ${args.current}`);
        streamerBotClient.triggerEvent('JoystickTV_TipGoalIncreased', { ...common, ...args });
        break;
      }

      // Tip menu events
      case 'tip_menu_item_locked': {
        const args = {
          title: data.title || '',
          amount: data.amount || 0,
          channelId,
          platform: 'joystick'
        };
        logger.info(`Tip menu item locked: "${args.title}"`);
        streamerBotClient.triggerEvent('JoystickTV_TipMenuItemLocked', { ...common, ...args });
        break;
      }

      case 'tip_menu_item_unlocked': {
        const args = {
          title: data.title || '',
          amount: data.amount || 0,
          channelId,
          platform: 'joystick'
        };
        logger.info(`Tip menu item unlocked: "${args.title}"`);
        streamerBotClient.triggerEvent('JoystickTV_TipMenuItemUnlocked', { ...common, ...args });
        break;
      }

      // Count update events (high frequency — logged at debug level)
      case 'follower_count_updated': {
        const args = { count: data.number_of_followers || 0, channelId, platform: 'joystick' };
        logger.debug(`Follower count updated: ${args.count}`);
        streamerBotClient.triggerEvent('JoystickTV_FollowerCountUpdated', { ...common, ...args });
        break;
      }

      case 'subscriber_count_updated': {
        const args = { count: data.number_of_subscribers || 0, channelId, platform: 'joystick' };
        logger.debug(`Subscriber count updated: ${args.count}`);
        streamerBotClient.triggerEvent('JoystickTV_SubscriberCountUpdated', { ...common, ...args });
        break;
      }

      case 'viewer_count_updated': {
        const args = { count: data.number_of_viewers || 0, channelId, platform: 'joystick' };
        logger.debug(`Viewer count updated: ${args.count}`);
        streamerBotClient.triggerEvent('JoystickTV_ViewerCountUpdated', { ...common, ...args });
        break;
      }

      // Stream / device status events
      case 'stream_mode_updated': {
        const args = {
          user: data.who || 'Unknown',
          mode: msg.text || '',
          channelId,
          platform: 'joystick'
        };
        logger.info(`Stream mode updated by ${args.user}: ${args.mode}`);
        streamerBotClient.triggerEvent('JoystickTV_StreamModeUpdated', { ...common, ...args });
        break;
      }

      case 'bitrate_too_high': {
        const args = {
          user: data.who || 'Unknown',
          amount: data.amount || 0,
          message: msg.text || '',
          channelId,
          platform: 'joystick'
        };
        logger.warn(`Bitrate too high: ${args.amount}kbps`);
        streamerBotClient.triggerEvent('JoystickTV_BitrateTooHigh', { ...common, ...args });
        break;
      }

      case 'device_disconnected': {
        const args = { timestamp: occurredAt, channelId, platform: 'joystick' };
        logger.info('Device disconnected');
        streamerBotClient.triggerEvent('JoystickTV_DeviceDisconnected', { ...common, ...args });
        break;
      }

      // Ignored / internal events
      case 'dropin_stream':       // outgoing drop-in (bot dropping into another stream — not useful here)
      case 'scene_updated':       // native overlay scenes — not relevant to bots
      case 'settings_updated':    // internal streamer settings update
      case 'device_settings_updated': // device vibration config update
        logger.debug(`Ignored internal event: ${type}`);
        break;

      default:
        logger.debug(`Unhandled v2 event type: ${type}`);
        logger.debug(`Data: ${JSON.stringify(msg)}`);
    }
  }

  handleChatMessage(data) {
    const args = {
      user: data.author?.username || 'Unknown',
      message: data.text || '',
      userId: data.author?.slug || '',
      messageId: data.messageId,
      channelId: data.channelId,
      platform: 'joystick'
    };
    
    logger.info(`Chat from ${args.user}: ${args.message}`);
    streamerBotClient.triggerEvent('JoystickTV_ChatMessage', args);
  }

  handleStreamEvent(data) {
    const type = data.type;
    
    try {
      const metadata = data.metadata ? JSON.parse(data.metadata) : {};
      
      switch (type) {
        case 'Tipped':
          const tipArgs = {
            user: metadata.who || 'Unknown',
            amount: metadata.how_much || 0,
            menuItem: metadata.tip_menu_item || '',
            channelId: data.channelId,
            platform: 'joystick'
          };
          logger.info(`Tip from ${tipArgs.user}: ${tipArgs.amount} tokens - ${tipArgs.menuItem}`);
          streamerBotClient.triggerEvent('JoystickTV_Tip', tipArgs);
          break;

        case 'WheelSpinClaimed':
          const wheelArgs = {
            user: metadata.who || 'Unknown',
            amount: metadata.how_much || 0,
            prize: metadata.prize || '',
            channelId: data.channelId,
            platform: 'joystick'
          };
          logger.info(`Wheel spin by ${wheelArgs.user}: won ${wheelArgs.prize}`);
          streamerBotClient.triggerEvent('JoystickTV_WheelSpin', wheelArgs);
          break;

        case 'Followed':
          const followArgs = {
            user: metadata.who || 'Unknown',
            channelId: data.channelId,
            platform: 'joystick'
          };
          logger.info(`New follower: ${followArgs.user}`);
          streamerBotClient.triggerEvent('JoystickTV_Follow', followArgs);
          break;

        case 'Started':
          const startArgs = {
            timestamp: data.createdAt,
            channelId: data.channelId,
            platform: 'joystick'
          };
          logger.info('Stream started');
          streamerBotClient.triggerEvent('JoystickTV_StreamStarted', startArgs);
          break;

        case 'Ended':
        case 'StreamEnding':
          const endArgs = {
            timestamp: data.createdAt,
            channelId: data.channelId,
            platform: 'joystick'
          };
          logger.info('Stream ended');
          streamerBotClient.triggerEvent('JoystickTV_StreamEnded', endArgs);
          break;

        case 'Subscribed':
        case 'GiftedSubscriptions':
          const subArgs = {
            user: metadata.who || 'Unknown',
            tier: metadata.tier || '',
            giftCount: metadata.count || 1,
            channelId: data.channelId,
            platform: 'joystick'
          };
          
          if (type === 'GiftedSubscriptions') {
            logger.info(`${subArgs.user} gifted ${subArgs.giftCount} subscription(s)`);
            streamerBotClient.triggerEvent('JoystickTV_GiftedSubs', subArgs);
          } else {
            logger.info(`New subscriber: ${subArgs.user}`);
            streamerBotClient.triggerEvent('JoystickTV_Subscribe', subArgs);
          }
          break;

        case 'StreamDroppedIn':
          const dropInArgs = {
            streamer: metadata.who || 'Unknown',
            viewers: metadata.number_of_viewers || metadata.viewer_count || metadata.viewers || 0,
            channelId: data.channelId,
            platform: 'joystick'
          };
          logger.info(`${dropInArgs.streamer} dropped in with ${dropInArgs.viewers} viewers`);
          streamerBotClient.triggerEvent('JoystickTV_DropIn', dropInArgs);
          break;

        case 'StreamResuming':
          const resumingArgs = {
            timestamp: data.createdAt,
            channelId: data.channelId,
            platform: 'joystick'
          };
          logger.info('Stream resuming soon');
          streamerBotClient.triggerEvent('JoystickTV_StreamResuming', resumingArgs);
          break;

        case 'DeviceConnected':
          const deviceArgs = {
            timestamp: data.createdAt,
            channelId: data.channelId,
            platform: 'joystick'
          };
          logger.info('Device connected');
          streamerBotClient.triggerEvent('JoystickTV_DeviceConnected', deviceArgs);
          break;

        case 'TipGoalMet':
          const tipGoalArgs = {
            user: metadata.who || 'Unknown',
            amount: metadata.how_much || 0,
            goalName: metadata.goal_name || metadata.tip_menu_item || '',
            channelId: data.channelId,
            platform: 'joystick'
          };
          logger.info(`Tip goal met! Raw metadata: ${JSON.stringify(metadata)}`);
          streamerBotClient.triggerEvent('JoystickTV_TipGoalMet', tipGoalArgs);
          break;

        case 'SubscriberOnlyStarted':
          const subOnlyArgs = {
            channelId: data.channelId,
            timestamp: data.createdAt,
            platform: 'joystick'
          };
          logger.info(`Subscriber only mode started. Raw metadata: ${JSON.stringify(metadata)}`);
          streamerBotClient.triggerEvent('JoystickTV_SubscriberOnlyStarted', subOnlyArgs);
          break;

        default:
          logger.debug(`Unhandled stream event type: ${type}`);
          logger.debug(`Data: ${JSON.stringify(data)}`);
      }
    } catch (error) {
      logger.error(`Error handling stream event: ${error.message}`);
    }
  }

  handleUserPresence(data) {
    const type = data.type;
    const args = {
      user: data.text || 'Unknown',
      channelId: data.channelId,
      platform: 'joystick'
    };

    if (type === 'enter_stream') {
      logger.debug(`User entered: ${data.text}`);
      streamerBotClient.triggerEvent('JoystickTV_UserEntered', args);
    } else if (type === 'leave_stream') {
      logger.debug(`User left: ${data.text}`);
      streamerBotClient.triggerEvent('JoystickTV_UserLeft', args);
    } else {
      logger.debug(`Unknown UserPresence type: ${type}`);
    }
  }

  sendChatMessage(message, channelId) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      logger.error('Cannot send message: Not connected');
      return false;
    }

    if (!channelId) {
      logger.error('Cannot send message: No channelId specified');
      return false;
    }

    // Action Cable message format for sending messages
    // identifier must match the subscribe identifier exactly
    const payload = {
      command: 'message',
      identifier: JSON.stringify({
        channel: 'GatewayChannel',
        event_version: 'v2'
      }),
      data: JSON.stringify({
        action: 'send_message',
        text: message,
        channel_id: channelId
      })
    };

    logger.debug(`Sending chat message payload: ${JSON.stringify(payload)}`);

    try {
      this.ws.send(JSON.stringify(payload));
      logger.info(`Sent chat message to ${channelId}: ${message}`);
      return true;
    } catch (error) {
      logger.error(`Error sending message: ${error.message}`);
      return false;
    }
  }

  sendWhisper(username, message, channelId) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      logger.error('Cannot send whisper: Not connected');
      return false;
    }

    if (!channelId) {
      logger.error('Cannot send whisper: No channelId specified');
      return false;
    }

    if (!username) {
      logger.error('Cannot send whisper: No username specified');
      return false;
    }

    // Action Cable message format for sending whispers
    // identifier must match the subscribe identifier exactly
    const payload = {
      command: 'message',
      identifier: JSON.stringify({
        channel: 'GatewayChannel',
        event_version: 'v2'
      }),
      data: JSON.stringify({
        action: 'send_whisper',
        username: username,
        text: message,
        channel_id: channelId
      })
    };

    logger.debug(`Sending whisper payload: ${JSON.stringify(payload)}`);

    try {
      this.ws.send(JSON.stringify(payload));
      logger.info(`Sent whisper to ${username} on ${channelId}: ${message}`);
      return true;
    } catch (error) {
      logger.error(`Error sending whisper: ${error.message}`);
      return false;
    }
  }

  // Generic sender for moderation actions. Every action needs the target
  // channel's stable channel_id (from the event envelope).
  sendGatewayAction(action, fields, channelId) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      logger.error(`Cannot send ${action}: Not connected`);
      return false;
    }

    if (!channelId) {
      logger.error(`Cannot send ${action}: No channelId specified`);
      return false;
    }

    const payload = {
      command: 'message',
      identifier: JSON.stringify({
        channel: 'GatewayChannel',
        event_version: 'v2'
      }),
      data: JSON.stringify({
        action,
        ...fields,
        channel_id: channelId
      })
    };

    logger.debug(`Sending ${action} payload: ${JSON.stringify(payload)}`);

    try {
      this.ws.send(JSON.stringify(payload));
      logger.info(`Sent ${action} to ${channelId}`);
      return true;
    } catch (error) {
      logger.error(`Error sending ${action}: ${error.message}`);
      return false;
    }
  }

  deleteMessage(messageId, channelId) {
    if (!messageId) {
      logger.error('Cannot delete message: No messageId specified');
      return false;
    }
    return this.sendGatewayAction('delete_message', { message_id: messageId }, channelId);
  }

  muteUser(messageId, channelId) {
    if (!messageId) {
      logger.error('Cannot mute user: No messageId specified');
      return false;
    }
    return this.sendGatewayAction('mute_user', { message_id: messageId }, channelId);
  }

  unmuteUser(username, channelId) {
    if (!username) {
      logger.error('Cannot unmute user: No username specified');
      return false;
    }
    return this.sendGatewayAction('unmute_user', { username }, channelId);
  }

  blockUser(messageId, channelId) {
    if (!messageId) {
      logger.error('Cannot block user: No messageId specified');
      return false;
    }
    return this.sendGatewayAction('block_user', { message_id: messageId }, channelId);
  }

  scheduleReconnect() {
    logger.info(`Reconnecting in ${this.currentReconnectDelay / 1000}s...`);
    setTimeout(() => this.connect(), this.currentReconnectDelay);
    this.currentReconnectDelay = Math.min(
      this.currentReconnectDelay * 2,
      this.maxReconnectDelay
    );
  }

  getConnectedChannels() {
    return Array.from(this.connectedChannels.keys());
  }

  disconnect() {
    this.shouldReconnect = false;
    if (this.ws) {
      this.ws.close();
    }
  }
}

// Streamer.bot WebSocket Client
class StreamerBotClient {
  constructor() {
    this.ws = null;
    this.reconnectDelay = 5000;
    this.shouldReconnect = true;
    this.isConnected = false;
    this.actions = [];
    this.lastActionCheck = null;
  }

  connect() {
    const url = `ws://${config.streamerbot.host}:${config.streamerbot.port}/`;
    
    logger.info('Connecting to Streamer.bot...');
    this.ws = new WebSocket(url);

    this.ws.on('open', () => {
      logger.info('Connected to Streamer.bot');
      this.isConnected = true;
      this.subscribe();
    });

    this.ws.on('message', (data) => {
      try {
        const message = JSON.parse(data.toString());
        this.handleMessage(message);
      } catch (error) {
        logger.error(`Failed to parse Streamer.bot message: ${error.message}`);
      }
    });

    this.ws.on('error', (error) => {
      logger.error(`Streamer.bot WebSocket error: ${error.message}`);
    });

    this.ws.on('close', () => {
      logger.warn('Disconnected from Streamer.bot');
      this.isConnected = false;
      if (this.shouldReconnect) {
        logger.info(`Reconnecting to Streamer.bot in ${this.reconnectDelay / 1000}s...`);
        setTimeout(() => this.connect(), this.reconnectDelay);
      }
    });
  }

  subscribe() {
    const subscribeMessage = {
      request: 'Subscribe',
      id: 'joystick-integration',
      events: {
        General: ['Custom']
      }
    };
    
    this.send(subscribeMessage);
    this.getActions();

    // Only attempt authentication if credentials are configured
    const sbPassword = process.env.STREAMERBOT_PASSWORD;
    if (sbPassword) {
      setTimeout(() => {
        const authMessage = {
          request: 'Authenticate',
          password: sbPassword,
          id: 'auth-' + Date.now()
        };
        this.send(authMessage);
        logger.debug('Sent authentication request to Streamer.bot');
      }, 500);
    }
  }

  getActions() {
    const message = {
      request: 'GetActions',
      id: 'get-actions-' + Date.now()
    };
    
    this.send(message);
    logger.debug('Requested action list from Streamer.bot');
  }

  checkRequiredActions() {
    const requiredActions = [
      'JoystickTV_ChatMessage',
      'JoystickTV_Tip',
      'JoystickTV_WheelSpin',
      'JoystickTV_Follow',
      'JoystickTV_StreamStarted',
      'JoystickTV_StreamEnded',
      'JoystickTV_StreamResuming',
      'JoystickTV_Subscribe',
      'JoystickTV_Resubscribed',
      'JoystickTV_GiftedSubs',
      'JoystickTV_DropIn',
      'JoystickTV_DeviceConnected',
      'JoystickTV_TipGoalMet',
      'JoystickTV_SubscriberOnlyStarted',
      'JoystickTV_UserEntered',
      'JoystickTV_UserLeft',
      'JoystickTV_MilestoneCompleted'
    ];

    // Optional: only create these if you want to react to the event
    const optionalActions = [
      'JoystickTV_SubathonStarted',
      'JoystickTV_SubathonEnded',
      'JoystickTV_SubathonExtended',
      'JoystickTV_PvpStarted',
      'JoystickTV_PvpEnded',
      'JoystickTV_PvpRequested',
      'JoystickTV_PvpExpired',
      'JoystickTV_PvpExtended',
      'JoystickTV_UserMuted',
      'JoystickTV_UserUnmuted',
      'JoystickTV_ChatTimerStarted',
      'JoystickTV_ChatTimersCleared',
      'JoystickTV_TipGoalCreated',
      'JoystickTV_TipGoalDeleted',
      'JoystickTV_TipGoalUpdated',
      'JoystickTV_TipGoalIncreased',
      'JoystickTV_TipMenuItemLocked',
      'JoystickTV_TipMenuItemUnlocked',
      'JoystickTV_StreamModeUpdated',
      'JoystickTV_BitrateTooHigh',
      'JoystickTV_DeviceDisconnected',
      'JoystickTV_FollowerCountUpdated',
      'JoystickTV_SubscriberCountUpdated',
      'JoystickTV_ViewerCountUpdated'
    ];

    const has = name => this.actions.some(a => a.name === name);

    const missingActions = requiredActions.filter(n => !has(n));
    const existingActions = requiredActions.filter(has);

    return {
      required: requiredActions,
      existing: existingActions,
      missing: missingActions,
      total: requiredActions.length,
      found: existingActions.length,
      optional: optionalActions,
      optionalExisting: optionalActions.filter(has),
      optionalMissing: optionalActions.filter(n => !has(n))
    };
  }

  handleMessage(message) {
    logger.debug(`Received from Streamer.bot: ${JSON.stringify(message)}`);
    
    if (message.id && message.id.startsWith('get-actions-') && message.actions) {
      this.actions = message.actions;
      this.lastActionCheck = new Date();
      logger.info(`Loaded ${this.actions.length} actions from Streamer.bot`);
      
      const check = this.checkRequiredActions();
      if (check.missing.length > 0) {
        logger.warn(`Missing ${check.missing.length} required actions: ${check.missing.join(', ')}`);
      } else {
        logger.info('All required actions are configured in Streamer.bot');
      }
    }
    
    if (message.id && message.id.startsWith('auth-')) {
      if (message.status === 'ok') {
        logger.info('✓ Authenticated with Streamer.bot');
      } else {
        logger.warn('Authentication response: ' + JSON.stringify(message));
      }
    }
    
    if (message.id && message.id.startsWith('trigger-')) {
      if (message.status === 'ok') {
        logger.debug(`✓ Action executed successfully: ${message.id}`);
      } else {
        logger.error(`✗ Action execution failed: ${JSON.stringify(message)}`);
      }
    }
    
    if (message.event?.type === 'Custom' && message.data?.name === 'JoystickTV_SendMessage') {
      const chatMessage = message.data.message;
      if (chatMessage) {
        const channelId = Array.from(joystickClient.connectedChannels.keys())[0];
        joystickClient.sendChatMessage(chatMessage, channelId);
      }
    }

    if (message.event?.type === 'Custom' && message.data?.name === 'JoystickTV_DeleteMessage') {
      joystickClient.deleteMessage(message.data.messageId, firstConnectedChannel());
    }

    if (message.event?.type === 'Custom' && message.data?.name === 'JoystickTV_MuteUser') {
      joystickClient.muteUser(message.data.messageId, firstConnectedChannel());
    }

    if (message.event?.type === 'Custom' && message.data?.name === 'JoystickTV_UnmuteUser') {
      joystickClient.unmuteUser(message.data.username, firstConnectedChannel());
    }

    if (message.event?.type === 'Custom' && message.data?.name === 'JoystickTV_BlockUser') {
      joystickClient.blockUser(message.data.messageId, firstConnectedChannel());
    }

    if (message.event?.type === 'Custom' && message.data?.name === 'JoystickTV_UnbanUser') {
      unbanUserOnJoystick(message.data.username)
        .then(() => logger.info(`Unbanned ${message.data.username}`))
        .catch(error => logger.error(`JoystickTV_UnbanUser failed: ${error.message}`));
    }

    if (message.event?.type === 'Custom' && message.data?.name === 'JoystickTV_SendWhisper') {
      const whisperUsername = message.data.username;
      const whisperMessage = message.data.message;
      if (whisperUsername && whisperMessage) {
        const channelId = Array.from(joystickClient.connectedChannels.keys())[0];
        joystickClient.sendWhisper(whisperUsername, whisperMessage, channelId);
      } else {
        logger.error('JoystickTV_SendWhisper requires both username and message');
      }
    }
  }

  triggerEvent(eventName, args) {
    if (!this.isConnected) {
      logger.warn(`Cannot trigger event ${eventName}: Not connected to Streamer.bot`);
      return;
    }

    const message = {
      request: 'DoAction',
      action: {
        name: eventName
      },
      args: args,
      id: `trigger-${Date.now()}`
    };

    this.send(message);
    logger.debug(`Triggered event: ${eventName} with args: ${JSON.stringify(args)}`);
  }

  send(message) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  disconnect() {
    this.shouldReconnect = false;
    if (this.ws) {
      this.ws.close();
    }
  }
}

// Initialize clients
const joystickClient = new JoystickClient();
const streamerBotClient = new StreamerBotClient();

// HTTP API Server
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    joystick: joystickClient.ws?.readyState === WebSocket.OPEN,
    streamerbot: streamerBotClient.isConnected,
    uptime: process.uptime()
  });
});

app.get('/setup', (req, res) => {
  const authUrl = `${config.joystick.apiHost}/api/oauth/authorize?response_type=code&client_id=${config.joystick.clientId}&scope=bot&state=${Date.now()}`;
  
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <title>Joystick.TV OAuth Setup</title>
      <style>
        body { font-family: Arial, sans-serif; max-width: 800px; margin: 50px auto; padding: 20px; }
        .btn { display: inline-block; padding: 15px 30px; background: #667eea; color: white; text-decoration: none; border-radius: 5px; font-size: 18px; }
        .btn:hover { background: #5568d3; }
        pre { background: #f4f4f4; padding: 15px; border-radius: 5px; overflow-x: auto; }
      </style>
    </head>
    <body>
      <h1>🎮 Joystick.TV OAuth Setup</h1>
      <p>To connect this bridge to Joystick.TV, you need to authorize it as a bot application.</p>
      
      <h2>Current Configuration:</h2>
      <pre>Client ID: ${config.joystick.clientId}
Redirect URI: ${config.joystick.redirectUri}</pre>

      <h2>Setup Steps:</h2>
      <ol>
        <li>Click the button below to authorize this bot</li>
        <li>Log into Joystick.TV if you haven't already</li>
        <li>Grant the requested permissions</li>
        <li>You'll be redirected back here automatically</li>
      </ol>

      <a href="${authUrl}" class="btn">🔗 Authorize Bot on Joystick.TV</a>

      <h2>Connected Channels:</h2>
      <p>Channels that have authorized this bot:</p>
      <ul>
        ${Object.keys(tokenManager.tokens).map(ch => `<li>${ch}</li>`).join('') || '<li>None yet</li>'}
      </ul>
    </body>
    </html>
  `);
});

app.get('/oauth/callback', async (req, res) => {
  const { code } = req.query;

  if (!code) {
    return res.status(400).send('Missing authorization code');
  }

  try {
    const basicAuth = Buffer.from(`${config.joystick.clientId}:${config.joystick.clientSecret}`).toString('base64');
    const params = new URLSearchParams();
    params.append('grant_type', 'authorization_code');
    params.append('code', code);
    params.append('redirect_uri', config.joystick.redirectUri);

    const response = await axios.post(
      'https://api.joystick.tv/api/oauth/token',
      params.toString(),
      {
        headers: {
          'Authorization': `Basic ${basicAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json'
        }
      }
    );

    const { access_token, refresh_token, expires_in } = response.data;
    
    // The gateway/REST use the stable channel_id hash, which is NOT the JWT `sub`
    // (that is the installation id). Resolve it from /me/identity first.
    let channelId = null;
    try {
      const identityResponse = await axios.get('https://api.joystick.tv/api/v1/me/identity', {
        headers: {
          'Authorization': `Bearer ${access_token}`,
          'Content-Type': 'application/json'
        }
      });
      channelId = identityResponse.data.channel_id || identityResponse.data.username || null;
      logger.debug(`Resolved channel ID from /me/identity: ${channelId}`);
    } catch (apiError) {
      logger.warn(`Could not fetch channel identity: ${apiError.message}`);
    }

    if (!channelId) {
      try {
        const tokenParts = access_token.split('.');
        if (tokenParts.length === 3) {
          const payload = JSON.parse(Buffer.from(tokenParts[1], 'base64').toString());
          channelId = payload.channel_id || payload.username || null;
          logger.debug(`Decoded token payload: ${JSON.stringify(payload)}`);
        }
      } catch (decodeError) {
        logger.warn(`Could not decode JWT: ${decodeError.message}`);
      }
    }

    if (!channelId) {
      channelId = `channel_${Date.now()}`;
      logger.warn('Falling back to a temporary channel id — outbound chat may fail until an event arrives');
    }
    
    if (tokenManager.hasToken(channelId)) {
      logger.info(`Updating existing token for channel: ${channelId}`);
    } else {
      logger.info(`New authorization for channel: ${channelId}`);
    }
    
    tokenManager.setToken(channelId, access_token, refresh_token, expires_in);
    
    logger.info(`✓ OAuth complete! Token saved for channel: ${channelId}`);
    
    res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Authorization Successful</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 800px; margin: 50px auto; padding: 20px; text-align: center; }
          .success { background: #d1fae5; border: 1px solid #6ee7b7; padding: 30px; border-radius: 10px; margin: 20px 0; }
          h1 { color: #065f46; }
        </style>
      </head>
      <body>
        <div class="success">
          <h1>✓ Authorization Successful!</h1>
          <p>Your Joystick.TV account has been connected.</p>
          <p>Channel ID: <strong>${channelId}</strong></p>
          <p>You can now close this window and return to the main interface.</p>
        </div>
        <a href="/">← Back to Control Panel</a>
      </body>
      </html>
    `);

    if (!joystickClient.ws || joystickClient.ws.readyState !== WebSocket.OPEN) {
      setTimeout(() => joystickClient.connect(), 1000);
    }

  } catch (error) {
    logger.error(`OAuth error: ${error.message}`);
    if (error.response) {
      logger.error(`Server response: ${error.response.status} - ${JSON.stringify(error.response.data)}`);
    }
    res.status(500).send(`Authorization failed: ${error.message}`);
  }
});

app.post('/chat/send', (req, res) => {
  const { message, channelId } = req.body;
  
  if (!message) {
    return res.status(400).json({ error: 'Message is required' });
  }

  let targetChannel = channelId;
  if (!targetChannel && joystickClient.connectedChannels) {
    const channels = Array.from(joystickClient.connectedChannels.keys());
    if (channels.length > 0) {
      targetChannel = channels[0];
    } else {
      return res.status(400).json({ error: 'No connected channels' });
    }
  }

  const success = joystickClient.sendChatMessage(message, targetChannel);
  res.json({ success, channelId: targetChannel });
});

app.post('/chat/whisper', (req, res) => {
  const { username, message, channelId } = req.body;

  if (!username) {
    return res.status(400).json({ error: 'Username is required' });
  }

  if (!message) {
    return res.status(400).json({ error: 'Message is required' });
  }

  let targetChannel = channelId;
  if (!targetChannel && joystickClient.connectedChannels) {
    const channels = Array.from(joystickClient.connectedChannels.keys());
    if (channels.length > 0) {
      targetChannel = channels[0];
    } else {
      return res.status(400).json({ error: 'No connected channels' });
    }
  }

  const success = joystickClient.sendWhisper(username, message, targetChannel);
  res.json({ success, channelId: targetChannel, username });
});

app.post('/chat/delete', (req, res) => {
  const { messageId, channelId } = req.body || {};

  if (!messageId) {
    return res.status(400).json({ error: 'messageId is required' });
  }

  const targetChannel = channelId || firstConnectedChannel();
  if (!targetChannel) {
    return res.status(400).json({ error: 'No connected channels' });
  }

  const success = joystickClient.deleteMessage(messageId, targetChannel);
  res.json({ success, channelId: targetChannel });
});

app.post('/chat/mute', (req, res) => {
  const { messageId, channelId } = req.body || {};

  if (!messageId) {
    return res.status(400).json({ error: 'messageId is required' });
  }

  const targetChannel = channelId || firstConnectedChannel();
  if (!targetChannel) {
    return res.status(400).json({ error: 'No connected channels' });
  }

  const success = joystickClient.muteUser(messageId, targetChannel);
  res.json({ success, channelId: targetChannel });
});

app.post('/chat/unmute', (req, res) => {
  const { username, channelId } = req.body || {};

  if (!username) {
    return res.status(400).json({ error: 'Username is required' });
  }

  const targetChannel = channelId || firstConnectedChannel();
  if (!targetChannel) {
    return res.status(400).json({ error: 'No connected channels' });
  }

  const success = joystickClient.unmuteUser(username, targetChannel);
  res.json({ success, channelId: targetChannel, username });
});

app.post('/chat/ban', (req, res) => {
  const { messageId, channelId } = req.body || {};

  if (!messageId) {
    return res.status(400).json({ error: 'messageId is required' });
  }

  const targetChannel = channelId || firstConnectedChannel();
  if (!targetChannel) {
    return res.status(400).json({ error: 'No connected channels' });
  }

  const success = joystickClient.blockUser(messageId, targetChannel);
  res.json({ success, channelId: targetChannel });
});

app.post('/chat/unban', async (req, res) => {
  const { username } = req.body || {};

  if (!username) {
    return res.status(400).json({ error: 'Username is required' });
  }

  try {
    const data = await unbanUserOnJoystick(username);
    res.json({ success: true, username, data });
  } catch (error) {
    logger.error(`Failed to unban ${username}: ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

app.get('/status', (req, res) => {
  const connectedChannels = joystickClient.connectedChannels ? 
    Array.from(joystickClient.connectedChannels.keys()) : [];
  
  res.json({
    joystick: {
      connected: joystickClient.ws?.readyState === WebSocket.OPEN,
      connectedChannels: connectedChannels,
      hasCredentials: !!(config.joystick.clientId && config.joystick.clientSecret)
    },
    streamerbot: {
      connected: streamerBotClient.isConnected,
      host: config.streamerbot.host,
      port: config.streamerbot.port,
      actionsLoaded: streamerBotClient.actions.length,
      lastActionCheck: streamerBotClient.lastActionCheck
    }
  });
});

app.get('/api/actions/check', (req, res) => {
  if (!streamerBotClient.isConnected) {
    return res.status(503).json({ error: 'Not connected to Streamer.bot' });
  }

  const check = streamerBotClient.checkRequiredActions();
  res.json(check);
});

app.post('/api/actions/refresh', (req, res) => {
  if (!streamerBotClient.isConnected) {
    return res.status(503).json({ error: 'Not connected to Streamer.bot' });
  }

  streamerBotClient.getActions();
  res.json({ success: true, message: 'Action refresh requested' });
});

app.post('/api/test/chat', (req, res) => {
  const { user, message } = req.body;
  
  const args = {
    user: user || 'TestUser',
    message: message || 'This is a test message',
    userId: 'test_123',
    platform: 'joystick_test'
  };
  
  streamerBotClient.triggerEvent('JoystickTV_ChatMessage', args);
  logger.info(`Test trigger: ChatMessage from ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_ChatMessage', args });
});

app.post('/api/test/tip', (req, res) => {
  const { user, amount, menuItem } = req.body;
  
  const args = {
    user: user || 'TestUser',
    amount: amount || 100,
    menuItem: menuItem || 'Test Reward',
    userId: 'test_123',
    platform: 'joystick_test'
  };
  
  streamerBotClient.triggerEvent('JoystickTV_Tip', args);
  logger.info(`Test trigger: Tip from ${args.user} - ${args.amount} tokens`);
  res.json({ success: true, event: 'JoystickTV_Tip', args });
});

app.post('/api/test/wheel', (req, res) => {
  const { user, amount, prize } = req.body;
  
  const args = {
    user: user || 'TestUser',
    amount: amount || 50,
    prize: prize || 'Test Prize',
    isSubSpin: false,
    userId: 'test_123',
    platform: 'joystick_test'
  };
  
  streamerBotClient.triggerEvent('JoystickTV_WheelSpin', args);
  logger.info(`Test trigger: WheelSpin by ${args.user} - won ${args.prize}`);
  res.json({ success: true, event: 'JoystickTV_WheelSpin', args });
});

app.post('/api/test/follow', (req, res) => {
  const { user } = req.body;
  
  const args = {
    user: user || 'TestUser',
    userId: 'test_123',
    platform: 'joystick_test'
  };
  
  streamerBotClient.triggerEvent('JoystickTV_Follow', args);
  logger.info(`Test trigger: Follow from ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_Follow', args });
});

app.post('/api/test/stream-started', (req, res) => {
  const args = {
    timestamp: new Date().toISOString(),
    platform: 'joystick_test'
  };
  
  streamerBotClient.triggerEvent('JoystickTV_StreamStarted', args);
  logger.info('Test trigger: StreamStarted');
  res.json({ success: true, event: 'JoystickTV_StreamStarted', args });
});

app.post('/api/test/stream-ended', (req, res) => {
  const args = {
    timestamp: new Date().toISOString(),
    duration: '3600',
    platform: 'joystick_test'
  };
  
  streamerBotClient.triggerEvent('JoystickTV_StreamEnded', args);
  logger.info('Test trigger: StreamEnded');
  res.json({ success: true, event: 'JoystickTV_StreamEnded', args });
});

app.post('/api/test/subscribe', (req, res) => {
  const { user, amount } = req.body;

  const args = {
    user: user || 'TestUser',
    amount: amount || 399,
    platform: 'joystick_test'
  };

  streamerBotClient.triggerEvent('JoystickTV_Subscribe', args);
  logger.info(`Test trigger: Subscribe from ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_Subscribe', args });
});

app.post('/api/test/resubscribed', (req, res) => {
  const { user, howLong, amount } = req.body;

  const args = {
    user: user || 'TestUser',
    howLong: howLong || 3,
    amount: amount || 499,
    platform: 'joystick_test'
  };

  streamerBotClient.triggerEvent('JoystickTV_Resubscribed', args);
  logger.info(`Test trigger: Resubscribed from ${args.user} (${args.howLong} months)`);
  res.json({ success: true, event: 'JoystickTV_Resubscribed', args });
});

app.post('/api/test/gifted-subs', (req, res) => {
  const { user, giftCount } = req.body;
  
  const args = {
    user: user || 'TestGifter',
    userId: 'test_123',
    tier: 'Tier 1',
    giftCount: giftCount || 5,
    platform: 'joystick_test'
  };
  
  streamerBotClient.triggerEvent('JoystickTV_GiftedSubs', args);
  logger.info(`Test trigger: ${args.user} gifted ${args.giftCount} subs`);
  res.json({ success: true, event: 'JoystickTV_GiftedSubs', args });
});

app.post('/api/test/stream-resuming', (req, res) => {
  const args = {
    timestamp: new Date().toISOString(),
    platform: 'joystick_test'
  };

  streamerBotClient.triggerEvent('JoystickTV_StreamResuming', args);
  logger.info('Test trigger: StreamResuming');
  res.json({ success: true, event: 'JoystickTV_StreamResuming', args });
});

app.post('/api/test/drop-in', (req, res) => {
  const { streamer, viewers, text } = req.body;

  const args = {
    streamer: streamer || 'TestStreamer',
    viewers: viewers || 25,
    text: text || `${streamer || 'TestStreamer'} and friends dropped in!`,
    platform: 'joystick_test'
  };

  streamerBotClient.triggerEvent('JoystickTV_DropIn', args);
  logger.info(`Test trigger: ${args.streamer} dropped in with ${args.viewers} viewers`);
  res.json({ success: true, event: 'JoystickTV_DropIn', args });
});

app.post('/api/test/milestone', (req, res) => {
  const { user, title, amount } = req.body;

  const args = {
    user: user || 'TestUser',
    title: title || 'Test Milestone',
    amount: amount || 2000,
    platform: 'joystick_test'
  };

  streamerBotClient.triggerEvent('JoystickTV_MilestoneCompleted', args);
  logger.info(`Test trigger: Milestone "${args.title}" completed by ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_MilestoneCompleted', args });
});

app.post('/api/test/subathon-started', (req, res) => {
  const args = {
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    startingDuration: 3600,
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_SubathonStarted', args);
  logger.info('Test trigger: SubathonStarted');
  res.json({ success: true, event: 'JoystickTV_SubathonStarted', args });
});

app.post('/api/test/subathon-ended', (req, res) => {
  const { reason } = req.body;
  const args = {
    reason: reason || 'natural_zero',
    bankedSeconds: 0,
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_SubathonEnded', args);
  logger.info('Test trigger: SubathonEnded');
  res.json({ success: true, event: 'JoystickTV_SubathonEnded', args });
});

app.post('/api/test/subathon-extended', (req, res) => {
  const { user, seconds, source } = req.body;
  const args = {
    user: user || 'TestUser',
    seconds: seconds || 90,
    source: source || 'Tip',
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_SubathonExtended', args);
  logger.info(`Test trigger: SubathonExtended by ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_SubathonExtended', args });
});

app.post('/api/test/pvp-started', (req, res) => {
  const { user } = req.body;
  const args = {
    user: user || 'TestUser',
    where: 'TestStreamer',
    state: 'Started',
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_PvpStarted', args);
  logger.info(`Test trigger: PvpStarted with ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_PvpStarted', args });
});

app.post('/api/test/pvp-ended', (req, res) => {
  const { user } = req.body;
  const args = {
    user: user || 'TestUser',
    where: 'TestStreamer',
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_PvpEnded', args);
  logger.info(`Test trigger: PvpEnded with ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_PvpEnded', args });
});

app.post('/api/test/pvp-requested', (req, res) => {
  const { user } = req.body;
  const args = {
    user: user || 'TestUser',
    where: 'TestStreamer',
    expireAt: new Date(Date.now() + 300000).toISOString(),
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_PvpRequested', args);
  logger.info(`Test trigger: PvpRequested by ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_PvpRequested', args });
});

app.post('/api/test/user-muted', (req, res) => {
  const { user } = req.body;
  const args = { user: user || 'TestUser', platform: 'joystick_test' };
  streamerBotClient.triggerEvent('JoystickTV_UserMuted', args);
  logger.info(`Test trigger: UserMuted ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_UserMuted', args });
});

app.post('/api/test/user-unmuted', (req, res) => {
  const { user } = req.body;
  const args = { user: user || 'TestUser', platform: 'joystick_test' };
  streamerBotClient.triggerEvent('JoystickTV_UserUnmuted', args);
  logger.info(`Test trigger: UserUnmuted ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_UserUnmuted', args });
});

app.post('/api/test/chat-timer-started', (req, res) => {
  const { name } = req.body;
  const args = {
    name: name || 'Test Timer',
    endsAt: new Date(Date.now() + 600000).toISOString(),
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_ChatTimerStarted', args);
  logger.info(`Test trigger: ChatTimerStarted "${args.name}"`);
  res.json({ success: true, event: 'JoystickTV_ChatTimerStarted', args });
});

app.post('/api/test/tip-goal-created', (req, res) => {
  const { title, amount } = req.body;
  const args = {
    title: title || 'Test Goal',
    amount: amount || 5000,
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_TipGoalCreated', args);
  logger.info(`Test trigger: TipGoalCreated "${args.title}"`);
  res.json({ success: true, event: 'JoystickTV_TipGoalCreated', args });
});

app.post('/api/test/tip-goal-increased', (req, res) => {
  const { user, amount } = req.body;
  const args = {
    user: user || 'TestUser',
    amount: amount || 50,
    previous: 30,
    current: 80,
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_TipGoalIncreased', args);
  logger.info(`Test trigger: TipGoalIncreased by ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_TipGoalIncreased', args });
});

app.post('/api/test/tip-menu-locked', (req, res) => {
  const { title, amount } = req.body;
  const args = {
    title: title || 'Test Item',
    amount: amount || 100,
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_TipMenuItemLocked', args);
  logger.info(`Test trigger: TipMenuItemLocked "${args.title}"`);
  res.json({ success: true, event: 'JoystickTV_TipMenuItemLocked', args });
});

app.post('/api/test/tip-menu-unlocked', (req, res) => {
  const { title, amount } = req.body;
  const args = {
    title: title || 'Test Item',
    amount: amount || 100,
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_TipMenuItemUnlocked', args);
  logger.info(`Test trigger: TipMenuItemUnlocked "${args.title}"`);
  res.json({ success: true, event: 'JoystickTV_TipMenuItemUnlocked', args });
});

app.post('/api/test/stream-mode-updated', (req, res) => {
  const { user, mode } = req.body;
  const args = {
    user: user || 'TestStreamer',
    mode: mode || 'PrivateChat | PrivateVideo',
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_StreamModeUpdated', args);
  logger.info(`Test trigger: StreamModeUpdated by ${args.user}`);
  res.json({ success: true, event: 'JoystickTV_StreamModeUpdated', args });
});

app.post('/api/test/bitrate-too-high', (req, res) => {
  const { amount } = req.body;
  const args = {
    user: 'TestStreamer',
    amount: amount || 10050,
    message: `Your stream bitrate is too high. Max: 8500kbps, got ${amount || 10050}`,
    platform: 'joystick_test'
  };
  streamerBotClient.triggerEvent('JoystickTV_BitrateTooHigh', args);
  logger.info(`Test trigger: BitrateTooHigh (${args.amount}kbps)`);
  res.json({ success: true, event: 'JoystickTV_BitrateTooHigh', args });
});

// Generic test trigger for any known JoystickTV_ action (used by the web panel
// for events without a dedicated test endpoint). Only whitelisted names allowed.
app.post('/api/test/event', (req, res) => {
  const { action, args } = req.body || {};
  const check = streamerBotClient.checkRequiredActions();
  const known = [...check.required, ...check.optional];

  if (!action || !known.includes(action)) {
    return res.status(400).json({ error: `Unknown action. Must be one of the JoystickTV_ actions.` });
  }

  const testArgs = {
    eventId: 'test-' + Date.now(),
    eventType: 'test',
    occurredAt: new Date().toISOString(),
    eventText: '',
    ...(args || {}),
    platform: 'joystick_test'
  };

  streamerBotClient.triggerEvent(action, testArgs);
  logger.info(`Test trigger: ${action}`);
  res.json({ success: true, event: action, args: testArgs });
});

// Helper: the first channel the gateway is receiving events for
function firstConnectedChannel() {
  return Array.from(joystickClient.connectedChannels.keys())[0] || null;
}

// Un-banning is REST-only in the Joystick API; bans themselves go over the gateway
async function unbanUserOnJoystick(username) {
  if (!username) {
    throw new Error('Username is required');
  }

  const accessToken = await getAccessToken();
  const response = await axios.delete(
    `https://api.joystick.tv/api/v1/chat/users/${encodeURIComponent(username)}/ban`,
    {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      }
    }
  );
  logger.info(`Unbanned user: ${username}`);
  return response.data;
}

// Helper: get a valid access token for the first connected channel, refreshing if needed
async function getAccessToken() {
  const channelId = Object.keys(tokenManager.tokens)[0];
  if (!channelId) {
    throw new Error('No authorized channels. Complete OAuth setup at /setup');
  }

  if (tokenManager.isTokenExpired(channelId)) {
    logger.info(`Token expired for channel ${channelId}, refreshing...`);
    const refreshed = await tokenManager.refreshToken(channelId);
    if (!refreshed) {
      throw new Error('Failed to refresh access token');
    }
  }

  return tokenManager.getToken(channelId).accessToken;
}

app.get('/api/recent-events', (req, res) => {
  res.json(recentEvents);
});

app.get('/api/subscribers', async (req, res) => {
  try {
    const accessToken = await getAccessToken();
    let subscribers = [];
    let page = 1;
    const perPage = 100;

    while (true) {
      const response = await axios.get('https://api.joystick.tv/api/v1/subscribers', {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        params: { page, per_page: perPage }
      });

      const data = response.data;
      const batch = Array.isArray(data) ? data : (data.items || []);
      subscribers = subscribers.concat(batch);

      const nextPage = data.pagination ? data.pagination.next_page : null;
      if (batch.length < perPage || nextPage === null || nextPage === undefined) break;
      page = typeof nextPage === 'number' ? nextPage : page + 1;
    }

    res.json({ count: subscribers.length, subscribers });
  } catch (error) {
    logger.error(`Failed to fetch subscribers: ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/stream-settings', async (req, res) => {
  try {
    const accessToken = await getAccessToken();
    const response = await axios.get('https://api.joystick.tv/api/v1/me/stream', {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      }
    });
    res.json(response.data);
  } catch (error) {
    logger.error(`Failed to fetch stream settings: ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/stream-settings', async (req, res) => {
  const { stream_title, chat_welcome_message, banned_chat_words } = req.body;

  if (stream_title === undefined && chat_welcome_message === undefined && banned_chat_words === undefined) {
    return res.status(400).json({ error: 'At least one field required: stream_title, chat_welcome_message, banned_chat_words' });
  }

  const updatePayload = {};
  if (stream_title !== undefined) updatePayload.stream_title = stream_title;
  if (chat_welcome_message !== undefined) updatePayload.chat_welcome_message = chat_welcome_message;
  if (banned_chat_words !== undefined) updatePayload.banned_chat_words = banned_chat_words;

  try {
    const accessToken = await getAccessToken();
    const response = await axios.put(
      'https://api.joystick.tv/api/v1/me/stream',
      updatePayload,
      {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        }
      }
    );
    logger.info(`Stream settings updated: ${JSON.stringify(updatePayload)}`);
    res.json(response.data);
  } catch (error) {
    logger.error(`Failed to update stream settings: ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

function start() {
  logger.info('═══════════════════════════════════════════════════════════');
  logger.info('  Joystick.TV to Streamer.bot Bridge');
  logger.info('═══════════════════════════════════════════════════════════');
  logger.info('');

  if (!config.joystick.clientId || !config.joystick.clientSecret) {
    logger.warn('⚠️  Joystick.TV credentials not configured');
    logger.warn('   Set JOYSTICK_CLIENT_ID and JOYSTICK_CLIENT_SECRET');
    logger.warn('   Then visit http://localhost:3000/setup to complete OAuth');
    logger.info('');
  } else {
    logger.info('✓ Joystick.TV credentials configured');
    logger.info('  Client ID: ' + config.joystick.clientId);
    logger.info('  Authorized channels: ' + Object.keys(tokenManager.tokens).length);
  }

  logger.info('✓ Streamer.bot target: ' + config.streamerbot.host + ':' + config.streamerbot.port);
  logger.info('✓ Web UI will be available on port ' + config.server.port);
  logger.info('');
  logger.info('═══════════════════════════════════════════════════════════');
  logger.info('');

  joystickClient.connect();
  streamerBotClient.connect();

  app.listen(config.server.port, () => {
    logger.info(`HTTP API server listening on port ${config.server.port}`);
    logger.info(`Web UI: http://localhost:${config.server.port}`);
    logger.info(`OAuth Setup: http://localhost:${config.server.port}/setup`);
    logger.info('');
  });
}

process.on('SIGTERM', () => {
  logger.info('SIGTERM received, shutting down gracefully...');
  joystickClient.disconnect();
  streamerBotClient.disconnect();
  process.exit(0);
});

process.on('SIGINT', () => {
  logger.info('SIGINT received, shutting down gracefully...');
  joystickClient.disconnect();
  streamerBotClient.disconnect();
  process.exit(0);
});

start();
