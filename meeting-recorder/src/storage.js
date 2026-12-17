// Storage drivers. Both expose the same small interface:
//   putJSON(key, obj) / getJSON(key) / putFile(key, localPath, contentType)
//   list(prefix) -> keys / remove(prefix) / sendMedia(key, req, res, contentType)
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

class LocalStorage {
  constructor(root) {
    this.root = root;
    fs.mkdirSync(root, { recursive: true });
  }
  p(key) {
    const full = path.resolve(this.root, key);
    if (!full.startsWith(this.root)) throw new Error("bad key");
    return full;
  }
  async putJSON(key, obj) {
    const file = this.p(key);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(obj, null, 2));
    await fsp.rename(tmp, file);
  }
  async getJSON(key) {
    try {
      return JSON.parse(await fsp.readFile(this.p(key), "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }
  async putFile(key, localPath) {
    const file = this.p(key);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.copyFile(localPath, file);
  }
  async localPath(key) {
    const file = this.p(key);
    return fs.existsSync(file) ? file : null;
  }
  async list(prefix) {
    const out = [];
    const walk = async (dir) => {
      let entries = [];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else out.push(path.relative(this.root, full).split(path.sep).join("/"));
      }
    };
    await walk(this.p(prefix));
    return out;
  }
  async remove(prefix) {
    await fsp.rm(this.p(prefix), { recursive: true, force: true });
  }
  async sendMedia(key, req, res, contentType) {
    const file = this.p(key);
    if (!fs.existsSync(file)) return res.sendStatus(404);
    res.sendFile(file, { headers: { "Content-Type": contentType } });
  }
}

class S3Storage {
  async init() {
    const { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } =
      await import("@aws-sdk/client-s3");
    const { Upload } = await import("@aws-sdk/lib-storage");
    const s = config.storage;
    if (!s.bucket) throw new Error("S3_BUCKET is required when STORAGE_DRIVER=s3");
    this.c = { PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectsCommand, Upload };
    this.bucket = s.bucket;
    this.prefix = s.prefix;
    this.client = new S3Client({ region: s.region, endpoint: s.endpoint, forcePathStyle: s.forcePathStyle });
    return this;
  }
  k(key) {
    return this.prefix + key;
  }
  async putJSON(key, obj) {
    await this.client.send(
      new this.c.PutObjectCommand({
        Bucket: this.bucket,
        Key: this.k(key),
        Body: JSON.stringify(obj, null, 2),
        ContentType: "application/json",
      }),
    );
  }
  async getJSON(key) {
    try {
      const r = await this.client.send(new this.c.GetObjectCommand({ Bucket: this.bucket, Key: this.k(key) }));
      return JSON.parse(await r.Body.transformToString());
    } catch (e) {
      if (e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }
  async putFile(key, localPath, contentType) {
    const up = new this.c.Upload({
      client: this.client,
      params: { Bucket: this.bucket, Key: this.k(key), Body: fs.createReadStream(localPath), ContentType: contentType },
    });
    await up.done();
  }
  async localPath() {
    return null;
  }
  async list(prefix) {
    const keys = [];
    let token;
    do {
      const r = await this.client.send(
        new this.c.ListObjectsV2Command({ Bucket: this.bucket, Prefix: this.k(prefix), ContinuationToken: token }),
      );
      for (const o of r.Contents || []) keys.push(o.Key.slice(this.prefix.length));
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }
  async remove(prefix) {
    const keys = await this.list(prefix);
    for (let i = 0; i < keys.length; i += 1000) {
      await this.client.send(
        new this.c.DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: keys.slice(i, i + 1000).map((k) => ({ Key: this.k(k) })) },
        }),
      );
    }
  }
  async sendMedia(key, req, res, contentType) {
    try {
      const r = await this.client.send(
        new this.c.GetObjectCommand({ Bucket: this.bucket, Key: this.k(key), Range: req.headers.range }),
      );
      res.status(r.ContentRange ? 206 : 200);
      res.setHeader("Content-Type", contentType);
      res.setHeader("Accept-Ranges", "bytes");
      if (r.ContentLength != null) res.setHeader("Content-Length", r.ContentLength);
      if (r.ContentRange) res.setHeader("Content-Range", r.ContentRange);
      r.Body.pipe(res);
    } catch (e) {
      if (e.name === "NoSuchKey") return res.sendStatus(404);
      throw e;
    }
  }
  // Download an object to a temp file (needed for local transcription engines).
  async download(key, dest) {
    const r = await this.client.send(new this.c.GetObjectCommand({ Bucket: this.bucket, Key: this.k(key) }));
    await new Promise((resolve, reject) => {
      const w = fs.createWriteStream(dest);
      r.Body.pipe(w).on("finish", resolve).on("error", reject);
    });
    return dest;
  }
}

export const storage =
  config.storage.driver === "s3"
    ? await new S3Storage().init()
    : new LocalStorage(path.join(config.dataDir, "store"));
