import type { Row } from "@puppi/sdk";

import type { MongoCollection, MongoDatabase, MongoSession } from "../src/index.js";

export interface Stored {
  _id: string;
  gen: string;
  row: Row;
}

/** In-memory stand-in for the driver methods this adapter calls. */
export class MemoryMongo implements MongoSession {
  private readonly databases = new Map<string, Map<string, Map<string, Stored>>>();

  db(name: string): MongoDatabase {
    let collections = this.databases.get(name);

    if (!collections) {
      collections = new Map();
      this.databases.set(name, collections);
    }

    return new MemoryDatabase(collections);
  }

  documents(database: string, collection: string): Stored[] {
    const docs = this.databases.get(database)?.get(collection);

    return docs ? [...docs.values()] : [];
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

class MemoryDatabase implements MongoDatabase {
  constructor(private readonly collections: Map<string, Map<string, Stored>>) {}

  collection(name: string): MongoCollection {
    return new MemoryCollection(this.collections, name);
  }

  createCollection(name: string): Promise<void> {
    if (this.collections.has(name)) {
      throw Object.assign(new Error("namespace exists"), { code: 48 });
    }

    this.collections.set(name, new Map());

    return Promise.resolve();
  }

  listCollections(filter?: { name?: string }): { toArray(): Promise<Array<{ name: string }>> } {
    const names = [...this.collections.keys()].filter((name) =>
      filter?.name === undefined ? true : name === filter.name,
    );

    return { toArray: () => Promise.resolve(names.map((name) => ({ name }))) };
  }
}

class MemoryCollection implements MongoCollection {
  constructor(
    private readonly collections: Map<string, Map<string, Stored>>,
    private readonly name: string,
  ) {}

  bulkWrite(
    operations: readonly {
      replaceOne: { filter: { _id: string }; replacement: Stored; upsert: true };
    }[],
  ): Promise<void> {
    const docs = this.ensure();

    for (const operation of operations) {
      const { filter, replacement } = operation.replaceOne;

      docs.set(replacement["_id"], structuredClone(replacement));

      if (filter["_id"] !== replacement["_id"]) {
        throw new Error("replacement _id must match the filter");
      }
    }

    return Promise.resolve();
  }

  deleteMany(filter: { gen?: { $ne: string } }): Promise<void> {
    const docs = this.collections.get(this.name);

    if (!docs) return Promise.resolve();

    const keep = filter.gen?.$ne;

    if (keep === undefined) {
      docs.clear();
      return Promise.resolve();
    }

    for (const [id, doc] of docs) {
      if (doc.gen !== keep) docs.delete(id);
    }

    return Promise.resolve();
  }

  find(): { toArray(): Promise<Stored[]> } {
    const docs = this.collections.get(this.name);

    return { toArray: () => Promise.resolve(docs ? [...docs.values()] : []) };
  }

  drop(): Promise<boolean> {
    return Promise.resolve(this.collections.delete(this.name));
  }

  private ensure(): Map<string, Stored> {
    let docs = this.collections.get(this.name);

    if (!docs) {
      docs = new Map();
      this.collections.set(this.name, docs);
    }

    return docs;
  }
}
