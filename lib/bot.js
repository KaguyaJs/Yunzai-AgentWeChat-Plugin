import { ApiError, part } from "./api.js";
import { Directory } from "./directory.js";
import { Messages, isGroup } from "./messages.js";
import { send, nativeForward } from "./send.js";
import { download } from "./media.js";
import { Rate } from "./state.js";

function allowed(id, allow, deny) {
  return !deny.includes(id) && (!allow.length || allow.includes(id));
}

function policy(opt, thread, user) {
  if (isGroup(thread)) {
    if (!opt.group || !allowed(thread, opt.allowGroups, opt.denyGroups))
      return false;
  } else {
    if (!opt.private) return false;
    user ??= thread;
  }
  return !user || allowed(user, opt.allowUsers, opt.denyUsers);
}

function unsupported() {
  throw new ApiError("unsupported_on_wechat");
}

function contact(ctx, thread) {
  return {
    bot: ctx.bot,
    self_id: ctx.selfId,
    sendMsg: (msg) => send(ctx, thread, msg),
    sendFile: (file, name) => send(ctx, thread, { type: "file", file, name }),
    getMsg: (id) => ctx.messages.get(thread, id),
    recallMsg: (id) => ctx.messages.recall(thread, id),
    getChatHistory: (before, count) =>
      ctx.messages.history(thread, before, count),
    makeForwardMsg: (nodes) => ctx.host.makeForwardMsg(nodes),
    sendForwardMsg: (nodes) =>
      send(
        ctx,
        thread,
        nodes?.type === "node" ? nodes : ctx.host.makeForwardMsg(nodes),
      ),
    getAvatarUrl: () => ctx.directory.avatar(thread),
  };
}

function friend(ctx, raw) {
  const { directory, ids } = ctx;
  const user_id = ids.show(raw);
  return {
    ...directory.fl.get(user_id),
    ...contact(ctx, raw),
    user_id,
    getInfo: () => directory.friend(raw, true),
    setRemark: (text) => directory.setRemark(raw, text),
    poke: () => ctx.bot.wx.pat(user_id, user_id),
  };
}

function member(ctx, room, raw) {
  const { ids, directory } = ctx;
  const group_id = ids.show(room);
  const user_id = ids.show(raw);
  const group = directory.gl.get(group_id);
  const info = directory.gml.get(group_id)?.get(user_id);
  const is_owner = group?.ownerId === raw;
  const is_admin = group?.administratorIds?.includes(raw) === true;
  return {
    ...friend(ctx, raw),
    ...info,
    group_id,
    user_id,
    is_owner,
    is_admin,
    role: is_owner ? "owner" : is_admin ? "admin" : "member",
    getInfo: () => directory.member(room, raw, true),
    poke: () => ctx.bot.wx.pat(group_id, user_id),
    setAdmin: (enable = true) => directory.setAdmin(room, raw, enable),
    setCard: (name) => ctx.bot.pickGroup(group_id).setCard(user_id, name),
    kick: () => ctx.bot.pickGroup(group_id).kickMember(user_id),
    mute: unsupported,
    setTitle: unsupported,
  };
}

function group(ctx, room) {
  const { directory, ids } = ctx;
  const group_id = ids.show(room);
  const members = (refresh = false) => directory.members(room, refresh);
  const change = (...args) => directory.changeGroup(room, ...args);
  const announce = (text) =>
    change("set_announcement", "PUT", "/announcement", { text });
  return {
    ...directory.gl.get(group_id),
    ...contact(ctx, room),
    group_id,
    getInfo: () => directory.group(room, true),
    getMemberMap: members,
    getMemberArray: async (refresh) => [...(await members(refresh)).values()],
    getMemberList: async (refresh) => [...(await members(refresh)).keys()],
    pickMember: (id) => member(ctx, room, ids.raw(id)),
    pokeMember: (id) => ctx.bot.wx.pat(group_id, id),
    setName: (name) => change("rename", "PATCH", "", { name }),
    sendNotice: announce,
    announce,
    getNotice: async () => (await directory.group(room, true)).announcement,
    clearNotice: () =>
      change("clear_announcement", "DELETE", "/announcement", undefined, false),
    setAdmin: (id, enable = true) =>
      directory.setAdmin(room, ids.raw(id), enable),
    setCard: (id, displayName) => {
      if (ids.raw(id) !== ctx.self) return unsupported();
      return change("my_name", "PUT", "/my-name", { displayName }, false);
    },
    kickMember: (id) =>
      change("remove_members", "DELETE", "/members", {
        members: [ids.raw(id)],
      }),
    muteMember: unsupported,
    muteAll: unsupported,
    setTitle: unsupported,
  };
}

function extensions(ctx) {
  const { api, opt, ids, capabilities, daemon } = ctx;
  const scopes = daemon.auth?.scopes || [];
  const permit = (scope) => scopes.includes("admin") || scopes.includes(scope);
  const features = {
    read: permit("read"),
    send: permit("send"),
    media: permit("media"),
    admin: opt.allowAdmin && permit("admin"),
    social: opt.allowSocial && permit("read"),
    mention: permit("send") && capabilities.textMentions,
    quote: permit("send") && capabilities.quotedTextSend,
    sticker: permit("send") && capabilities.stickers,
    combine: permit("send") && capabilities.messageForward,
    contactCard: permit("send") && capabilities.contactCardSend,
    location: permit("send") && capabilities.locationSend,
    pat: permit("send"),
  };
  const social = (path, query) => {
    if (!opt.allowSocial) throw new ApiError("social_disabled");
    return api.request(path, { query });
  };
  return {
    accountId: api.id,
    selfId: ctx.self,
    capabilities: structuredClone(capabilities),
    supports: (feature) =>
      Object.hasOwn(features, feature) && features[feature] === true,
    rawId: (id) => ids.raw(id),
    id: async (raw) => {
      const value = ids.show(raw);
      await ids.flushIds();
      return value;
    },
    status: ctx.check,
    profile: (refresh = false) =>
      api.request("/profile", { query: { refresh } }),
    moments: (query) => social("/moments", query),
    moment: (id) => social("/moments/" + part(id)),
    favorites: (query) => social("/favorites", query),
    favorite: (id) => social("/favorites/" + part(id)),
    requests: (query) => api.request("/contact-requests", { query }),
    sendStatus: (id) => api.request("/sends/" + part(id)),
    sendByKey: (key) =>
      api.request("/sends/by-idempotency-key", { query: { key } }),
    operation: (id) => api.request("/account-operations/" + part(id)),
    download: (id) => download(ctx, id),
    pat: (thread, user, referenceMessageId) =>
      send(ctx, ids.raw(thread), {
        type: "wx.pat",
        userId: ids.raw(user),
        referenceMessageId,
      }),
    share: (thread, data) =>
      send(ctx, ids.raw(thread), { ...data, type: "wx.link" }),
    contactCard: (thread, target) =>
      send(ctx, ids.raw(thread), {
        type: "wx.contact_card",
        contactId: ids.raw(target),
      }),
    location: (thread, pin) =>
      send(ctx, ids.raw(thread), { ...pin, type: "location" }),
    sticker: (thread, source) =>
      send(ctx, ids.raw(thread), { type: "wx.emoji", source }),
    forward: (thread, messageIds, sourceThread, title) =>
      nativeForward(
        ctx,
        ids.raw(thread),
        messageIds,
        sourceThread ? ids.raw(sourceThread) : undefined,
        title,
      ),
  };
}

export function createBot(ctx) {
  const { self, selfId, profile, ids, adapter, opt, daemon } = ctx;
  ctx.rate = new Rate();
  ctx.allowed = (thread, user) => policy(opt, thread, user);
  ctx.admin = () => {
    if (!opt.allowAdmin) throw new ApiError("admin_disabled");
  };
  const directory = (ctx.directory = new Directory(ctx));
  const messages = (ctx.messages = new Messages(ctx));
  const friends = () => directory.list("contacts");
  const groups = () => directory.list("groups");
  const pickFriend = (id) => friend(ctx, ids.raw(id));
  const pickGroup = (id) => {
    const room = ids.raw(id);
    if (!isGroup(room)) throw new ApiError("invalid_group_id");
    return group(ctx, room);
  };
  const nickname = profile?.nickname || self;
  return {
    adapter,
    platform: "WeChat",
    self_id: selfId,
    uin: selfId,
    nickname,
    info: { user_id: selfId, nickname, user_name: nickname },
    version: {
      id: adapter.id,
      name: adapter.name,
      impl: "agent-wechat",
      version: daemon.version.version,
    },
    stat: { start_time: Math.floor(Date.now() / 1000), online: 0 },
    get isOnline() {
      return this.stat.online === 1;
    },
    getAvatarUrl: () => directory.avatar(self),
    getInfo: () => ctx.api.request("/profile"),
    fl: directory.fl,
    gl: directory.gl,
    gml: directory.gml,
    pickFriend,
    pickUser: pickFriend,
    pickGroup,
    pickMember: (gid, uid) => pickGroup(gid).pickMember(uid),
    getFriendMap: friends,
    getGroupMap: groups,
    getFriendArray: async () => [...(await friends()).values()],
    getFriendList: async () => [...(await friends()).keys()],
    getGroupArray: async () => [...(await groups()).values()],
    getGroupList: async () => [...(await groups()).keys()],
    getGroupMemberMap: (gid, refresh) =>
      gid == null ? directory.gml : pickGroup(gid).getMemberMap(refresh),
    getGroupMemberList: (gid, refresh) => pickGroup(gid).getMemberList(refresh),
    getGroupMemberArray: (gid, refresh) =>
      pickGroup(gid).getMemberArray(refresh),
    getGroupMemberInfo: (gid, uid) => pickGroup(gid).pickMember(uid).getInfo(),
    sendFriendMsg: (uid, msg) => pickFriend(uid).sendMsg(msg),
    sendGroupMsg: (gid, msg) => pickGroup(gid).sendMsg(msg),
    sendMsg: (id, msg) => send(ctx, ids.raw(id), msg),
    sendFile: (id, file, name) =>
      send(ctx, ids.raw(id), { type: "file", file, name }),
    getMsg: (id) => messages.get(null, id),
    recallMsg: (id) => messages.recall(null, id),
    makeForwardMsg: (nodes) => ctx.host.makeForwardMsg(nodes),
    sendForwardMsg: (id, nodes) =>
      contact(ctx, ids.raw(id)).sendForwardMsg(nodes),
    setFriendAddRequest: (flag, approve = true) =>
      directory.accept(flag, approve),
    wx: extensions(ctx),
  };
}
