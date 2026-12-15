// Implements the logic for generating the events that update the
// bauble generation.
//
// Provides socket.io events of the form:
// io.emit('bauble', { user: 'JohnDoe1' })                  -> new bauble (random color)
// io.emit('bauble', { user: 'JohnDoe1', color: 'blue' })   -> recolor (or create in that color)
// io.emit('bauble', { user: 'JohnDoe1', size: 1 })         -> size 0 (base, default), 1 (2x) or 2 (3x)

const storage = require('../storage.js');

// Configuration
// Gifted subs amounts
// 5-19 standard bauble
// 20-99 bigger bauble
// 100+ biggest bauble
const BAUBLE_THRESHOLD = 5;
const BIGGER_BAUBLE_THRESHOLD = 20;
const BIGGEST_BAUBLE_THRESHOLD = 100;

// For the sake of baubles, tiers have these values:
const TIER_1_VALUE = 1;
const TIER_2_VALUE = 2;
const TIER_3_VALUE = 5;

const userId = process.env.TWITCH_USER_ID_MUSHU;
const BAUBLE_DATA_BLOB = `baubles.${userId}.json`

/**
 * Manages the state of the Parter Plus Widget logic.
 */
module.exports = class Baubles {
  constructor(botshu) {
    this.botshu = botshu;
  }

  #baubles = new Map(); // Key: 'username', Value: { user, color, size, giftCount }

  // For preventing sub gift spam/overcounting
  // See: https://twurple.js.org/docs/examples/chat/sub-gift-spam.html
  // undefined is a possible key because of anonymous gifts
  #giftCounts = new Map(); // <string | undefined, number>

  async initialize() {
    // Load state from storage
    await this.#loadBaubles();

    const chatClient = this.botshu.chatClient;

    // Events that will update baubles: gifted subs.
    chatClient.onCommunitySub((channel, gifterName, giftInfo) => {
      // Ignore anonymous gifts
      if (gifterName === undefined || gifterName === '') return;

      // Update giftCount map for anti sub gift event spam
      const previousGiftCount = this.#giftCounts.get(gifterName) ?? 0;
      this.#giftCounts.set(gifterName, previousGiftCount + giftInfo.count);

      const giftPoints = this.#getSubPoints(giftInfo.plan, giftInfo.count);
      this.#increaseBaublePoints(gifterName, giftPoints);
      chatClient.say(channel, `Thanks ${gifterName} for gifting subs! peepoSnow`);
    });

    chatClient.onSubGift((channel, recipientName, subInfo) => {
      const gifterName = subInfo.gifter;

      // Ignore anonymous gifts
      if (gifterName === undefined || gifterName === '') return;

      const previousGiftCount = this.#giftCounts.get(gifterName) ?? 0;
      if (previousGiftCount > 0) {
        // This is part of a random multi-gift, ignore event and update gift counter map
        this.#giftCounts.set(gifterName, previousGiftCount - 1);
      } else {
        // This is a person-specific (single) gifted sub event, count it towards the bauble
        const giftPoints = this.#getSubPoints(subInfo.plan, 1);
        this.#increaseBaublePoints(gifterName, giftPoints);
        chatClient.say(channel, `Thanks ${gifterName} for gifting a sub to ${recipientName}!`);
      }
    });

    // Change color command `!color blue`
    chatClient.onMessage((channel, user, text, msg) => {
      if (user === 'modshu') return;
      // Remove extra whitespace and get words in the message as an array
      const args = text.replace(/\s+/g, ' ').trim().split(' ');
      const command = args[0];
      const color = args[1];
      if (command === undefined || color === undefined) return;
      if (command !== '!color' && command !== '!colour') return;
      if (
        color === 'red' ||
        color === 'green' ||
        color === 'blue' ||
        color === 'purple' ||
        color === 'orange' ||
        color === 'gold') {
        // Valid color command

        // Get bauble data for gifter
        const baubleData = this.#baubles.get(user);
        if (baubleData !== undefined && baubleData.size !== null) {
          // Update color
          baubleData.color = color;
          this.#updateBauble(user, baubleData);
          chatClient.say(channel, `${user}, your bauble has been updated. peepoSnow`);
        }
      }
    });
  }

  /**
   * Used by the public endpoint to restore all baubles.
   * @returns An array of bauble objects
   */
  getBaublesList() {
    // Only show valid baubles
    return Array.from(this.#baubles.values()).filter(b => b.size !== null);
  }

  /**
   * Increase bauble count by the given number of points.
   * Creates one if it doesn't exist, renders it and saves it.
   * @param {*} gifterName Bauble's username to update
   * @param {*} points Equivalent tier 1 ones "points" to sum to the existing number
   */
  #increaseBaublePoints(gifterName, points) {
    // If new gifter, add fresh data
    if (!this.#baubles.has(gifterName)) {
      const newBauble = { user: gifterName, giftCount: 0 }
      this.#baubles.set(gifterName, newBauble);
    }

    // Get bauble data for gifter
    const baubleData = this.#baubles.get(gifterName);

    // Update total gifts by gifter
    const previousGiftTotal = baubleData?.giftCount ?? 0;
    baubleData.giftCount = previousGiftTotal + points;

    this.#updateBauble(gifterName, baubleData);
  }

  #updateBauble(gifterName, baubleData) {
    // Refresh bauble size
    baubleData.size = this.#getBaubleSizeFromPoints(baubleData.giftCount);
    // Only paint a bauble if applicable
    if (baubleData.size !== null) {
      this.#renderBauble(baubleData);
    }
    // Save bauble to state
    this.#baubles.set(gifterName, baubleData);
    // Save changes to storge
    this.#persistBaubles();
  }

  /**
   * Emits the event to the front-end.
   * @param {*} data 
   */
  #renderBauble(data) {
    // Broadcast the message to all connected clients
    this.botshu.io.emit('bauble', data);
  }

  /**
   * Save state to storage.
   */
  async #persistBaubles() {
    await storage.storeJsonToBlobStorage([...this.#baubles], BAUBLE_DATA_BLOB);
  }

  /**
   * Read state from storage.
   */
  async #loadBaubles() {
    const baubleData = await storage.readJsonFromBlobStorage(BAUBLE_DATA_BLOB);
    this.#baubles = new Map(baubleData);
  }

  /**
   * Get the equivalent number of sub points for different gifted sub tiers.
   * @param {*} tierString '1000', '2000', '3000' respectively as returned by the API
   * @param {*} amount amount of gifted subs of this tier
   * @returns The equivalent number of tier 1 subs
   */
  #getSubPoints(tierString, amount) {
    let points = amount;
    switch (tierString) {
      case '1000':
        points = amount * TIER_1_VALUE;
        break;

      case '2000':
        points = amount * TIER_2_VALUE;
        break;

      case '3000':
        points = amount * TIER_3_VALUE;
        break;

      default:
        points = amount;
        break;
    }
    return points;
  }

  #getBaubleSizeFromPoints(points) {
    if (points >= BIGGEST_BAUBLE_THRESHOLD) return 2;
    if (points >= BIGGER_BAUBLE_THRESHOLD) return 1;
    if (points >= BAUBLE_THRESHOLD) return 0;
    return null;
  }
}
