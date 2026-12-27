import { ApiError, part } from "./api.js";
import { Cache } from "./state.js";
import { imageUri } from "./media.js";

function role(group, raw) {
  const is_owner = group?.ownerId === raw;
  const is_admin = group?.administratorIds?.includes(raw) === true;
  return {
    is_owner,
    is_admin,
    role: is_owner ? "owner" : is_admin ? "admin" : "member",
  };
}

export class Directory {
  loading = new Map();
  loaded = new Map();
  snapshots = new WeakSet();

  constructor(ctx) {
    this.ctx = ctx;
    const ttl = ctx.opt.cacheTtlSeconds * 1000;
    this.fl = new Cache(ctx.opt.maxContacts, ttl);
    this.gl = new Cache(ctx.opt.maxContacts, ttl);
    this.gml = new Cache(ctx.opt.maxMemberGroups, ttl);
    this.avatars = new Cache(32, ttl);
  }

  prune() {
    for (const cache of [
      this.fl,
      this.gl,
      this.gml,
      this.avatars,
      this.ctx.messages.cache,
    ])
      cache.prune();
  }

  async once(key, load) {
    if (!this.loading.has(key))
      this.loading.set(
        key,
        load().finally(() => this.loading.delete(key)),
      );
    return this.loading.get(key);
  }

  friendInfo(contact) {
    return {
      user_id: this.ctx.ids.show(contact.id),
      nickname: contact.nickname || contact.displayName || contact.id,
      name: contact.displayName,
      remark: contact.remark,
      ...contact,
    };
  }

  groupInfo(group) {
    return {
      ...group,
      group_id: this.ctx.ids.show(group.id),
      group_name: group.name || group.displayName || group.id,
      owner_id: group.ownerId ? this.ctx.ids.show(group.ownerId) : null,
      ...role(group, this.ctx.self),
    };
  }

  memberInfo(group, member) {
    return {
      ...member,
      group_id: group.group_id,
      user_id: this.ctx.ids.show(member.id),
      nickname: member.nickname || member.displayName || member.id,
      card: member.roomDisplayName || member.displayName,
      ...role(group, member.id),
    };
  }

  async list(kind, warm = false) {
    const groups = kind === "groups";
    const target = groups ? this.gl : this.fl;
    if (
      !warm &&
      Date.now() - (this.loaded.get(kind) || 0) <
        this.ctx.opt.cacheTtlSeconds * 1000
    )
      return target;
    return this.once(kind, async () => {
      const result = new Map();
      let partial = false;
      for await (const page of this.ctx.api.pages("/" + kind)) {
        partial ||= Boolean(page.coverage?.partial);
        for (const item of page.items) {
          if (
            item.deleted ||
            (groups ? item.isInGroup === false : item.relation !== "friend")
          )
            continue;
          const row = groups ? this.groupInfo(item) : this.friendInfo(item);
          result.set(groups ? row.group_id : row.user_id, row);
          if (result.size > target.max) throw new ApiError("directory_limit");
        }
      }
      if (!partial && !warm) target.clear();
      for (const [id, row] of result)
        if (!warm || !target.has(id)) target.set(id, row);
      if (!partial) this.loaded.set(kind, Date.now());
      await this.ctx.ids.flushIds();
      return result;
    });
  }

  async warmup() {
    const results = await Promise.allSettled([
      this.list("contacts", true),
      this.list("groups", true),
    ]);
    if (
      results.some((entry) => entry.status === "rejected") &&
      !this.ctx.signal.aborted
    )
      this.ctx.log("warn", "通讯录预加载不完整，将按需查询");
  }

  async friend(raw, refresh = false) {
    const id = this.ctx.ids.show(raw);
    if (!refresh && this.fl.has(id)) return this.fl.get(id);
    const contact = await this.ctx.api.request("/contacts/" + part(raw));
    if (contact.id !== raw) throw new ApiError("contact_mismatch");
    const row = this.friendInfo(contact);
    if (contact.relation === "friend") this.fl.set(id, row);
    else this.fl.delete(id);
    await this.ctx.ids.flushIds();
    return row;
  }

  async group(raw, refresh = false) {
    const id = this.ctx.ids.show(raw);
    if (!refresh && this.gl.has(id)) return this.gl.get(id);
    const info = await this.ctx.api.request("/groups/" + part(raw));
    if (info.id !== raw) throw new ApiError("group_mismatch");
    if (info.isInGroup === false) {
      this.gl.delete(id);
      this.gml.delete(id);
      throw new ApiError("not_in_group");
    }
    const row = this.groupInfo(info);
    this.gl.set(id, row);
    await this.ctx.ids.flushIds();
    return row;
  }

  async members(raw, refresh = false) {
    const id = this.ctx.ids.show(raw);
    const cached = this.gml.get(id);
    if (!refresh && this.snapshots.has(cached)) return cached;
    return this.once("members:" + raw, async () => {
      const group = await this.group(raw);
      const members = new Map();
      let complete = true;
      for await (const page of this.ctx.api.pages(
        "/groups/" + part(raw) + "/members",
      )) {
        if (page.coverage?.partial !== false) complete = false;
        for (const item of page.items) {
          if (item.deleted) continue;
          const row = this.memberInfo(group, item);
          members.set(row.user_id, row);
          if (members.size > this.ctx.opt.maxContacts)
            throw new ApiError("directory_limit");
        }
      }
      if (complete) this.snapshots.add(members);
      group.member_count = members.size;
      this.gml.set(id, members);
      await this.ctx.ids.flushIds();
      return members;
    });
  }

  async member(room, raw, refresh = false) {
    const group = await this.group(room);
    const gid = group.group_id;
    const uid = this.ctx.ids.show(raw);
    let members = this.gml.get(gid);
    if (!refresh && members?.has(uid)) return members.get(uid);
    const result = await this.ctx.api.request(
      `/groups/${part(room)}/members/${part(raw)}`,
    );
    if (
      result.groupId !== room ||
      result.state !== "present" ||
      result.member?.id !== raw
    )
      throw new ApiError("member_unconfirmed");
    const row = this.memberInfo(group, result.member);
    if (!members || this.gml.get(gid) !== members) {
      members = this.gml.get(gid) || new Map();
      this.gml.set(gid, members);
    }
    if (members.size >= this.ctx.opt.maxContacts && !members.has(uid)) {
      members.delete(members.keys().next().value);
      this.snapshots.delete(members);
    }
    members.set(uid, row);
    await this.ctx.ids.flushIds();
    return row;
  }

  async prepare(room, user) {
    if (!room) return this.friend(user);
    const group = await this.group(room);
    if (this.ctx.opt.watchMembers && !this.gml.has(group.group_id))
      await this.members(room);
    return this.member(room, user);
  }

  async avatar(raw, refresh = false) {
    if (!refresh && this.avatars.has(raw)) return this.avatars.get(raw);
    const path =
      raw === this.ctx.self ? "/profile/avatar" : "/avatars/" + part(raw);
    const value = imageUri(
      await this.ctx.api.request(path, {
        binary: Math.min(this.ctx.opt.maxMediaBytes, 1048576),
      }),
    );
    this.avatars.set(raw, value);
    return value;
  }

  async setRemark(raw, remark) {
    this.ctx.admin();
    const contact = await this.friend(raw, true);
    if (!contact.privacyVersion) throw new ApiError("missing_contact_version");
    const result = await this.ctx.api.operation(
      "/contacts/" + part(raw),
      { expectedVersion: contact.privacyVersion, remark },
      { method: "PATCH", keyed: false },
    );
    this.fl.delete(contact.user_id);
    return result;
  }

  async changeGroup(room, action, method, suffix, body, keyed = true) {
    this.ctx.admin();
    const { api, ids, capabilities } = this.ctx;
    if (
      capabilities.groupMutations &&
      !capabilities.groupMutations.includes(action)
    )
      throw new ApiError("unsupported_group_change");
    const path = "/groups/" + part(room) + suffix;
    const result = await api.operation(path, body, { method, keyed });
    this.gl.delete(ids.show(room));
    return result;
  }

  async setAdmin(room, user, enable) {
    this.ctx.admin();
    const path = `/groups/${part(room)}/administrators/${part(user)}`;
    const result = await this.ctx.api.submit(path, undefined, {
      method: enable ? "PUT" : "DELETE",
      keyed: false,
    });
    const id = this.ctx.ids.show(room);
    this.gl.delete(id);
    this.gml.delete(id);
    return result;
  }

  async accept(flag, approve, version) {
    this.ctx.admin();
    if (!approve) throw new ApiError("unsupported_friend_rejection");
    const path = "/contact-requests/" + part(flag);
    const request = await this.ctx.api.request(path);
    if (
      !request.actionable ||
      request.direction !== "incoming" ||
      !request.version ||
      request.id !== flag ||
      (version && version !== request.version)
    )
      throw new ApiError("request_changed");
    return this.ctx.api.operation(path + "/accept", {
      expectedVersion: request.version,
    });
  }
}
