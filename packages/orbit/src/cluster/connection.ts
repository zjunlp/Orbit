import { CLUSTER_PROTOCOL, type NodeInfo } from "../contracts/index.ts";
import type { NodeClient } from "./client.ts";
import { SshObserver } from "./ssh.ts";
import { openWorker, type WorkerLink } from "./tunnel.ts";

interface Report {
  machine: string;
  mode: "observe" | "execute";
  error: string | null;
  info: NodeInfo;
}

export class SshConnection {
  readonly host: string;
  private readonly testLink?: (host: string) => Promise<NodeClient>;
  private readonly observer: SshObserver;
  private worker?: WorkerLink;
  private retryAt = 0;
  private issue: string | null = null;
  constructor(host: string, link?: (host: string) => Promise<NodeClient>) {
    this.host = host;
    this.observer = new SshObserver(host);
    this.testLink = link;
  }
  get client() {
    return this.worker?.client;
  }
  close() {
    this.observer.close();
    this.worker?.close();
    this.worker = undefined;
  }

  async read(
    observeOnly: boolean,
    expected?: string,
    checkMachine?: (machine: string) => void,
  ): Promise<Report> {
    if (observeOnly && this.worker) this.close();
    if (this.testLink && !observeOnly) {
      this.worker ??= { client: await this.testLink(this.host), close: () => {} };
      expected = this.host;
    }
    if (this.worker && expected) {
      try {
        return await this.report(this.worker.client, expected);
      } catch (err) {
        this.close();
        throw err;
      }
    }
    const snapshot = await this.observer.read(observeOnly);
    const { info, machine } = snapshot;
    if (expected && expected !== machine) {
      this.close();
      throw new Error("SSH host identity changed. Check the SSH alias.");
    }
    checkMachine?.(machine);
    if (!observeOnly) {
      if (!snapshot.docker) this.issue = "Docker missing or not accessible";
      else if (info.resources.gpus.length && !snapshot.gpuRuntime)
        this.issue = "NVIDIA container runtime unavailable";
      else if (Date.now() >= this.retryAt) {
        try {
          this.observer.close();
          this.worker = await openWorker(this.host, snapshot.arch);
          return await this.report(this.worker.client, machine);
        } catch (error) {
          this.close();
          this.issue = (error as Error).message;
          this.retryAt = Date.now() + 60000;
        }
      }
    }
    return { mode: "observe", machine, info, error: observeOnly ? null : this.issue };
  }

  private async report(client: NodeClient, machine: string): Promise<Report> {
    const info = await client.info();
    if (info.protocol !== CLUSTER_PROTOCOL)
      throw new Error(
        `cluster protocol ${info.protocol}, this node ${CLUSTER_PROTOCOL}; upgrade Orbit on both`,
      );
    if (info.name !== this.host && info.name !== machine)
      throw new Error("Unexpected worker identity");
    return {
      machine,
      mode: "execute",
      error: null,
      info: {
        ...info,
        name: this.host,
        resources: { ...info.resources, node: this.host },
        leases: info.leases.map((l) => ({ ...l, node: this.host })),
      },
    };
  }
}
