import { isDuplexStream } from "is-stream";
import type { Duplex } from "readable-stream";
import { pipeline } from "readable-stream";
import type { JsonRpcMiddleware } from "../json-rpc-engine";
import { createStreamMiddleware } from "../json-rpc-middleware-stream";
import { ObjectMultiplex } from "../object-multiplex";
import type SafeEventEmitter from "../safe-event-emitter";
import type { Json, JsonRpcParams } from "../utils";

import type { BaseProviderOptions } from "./BaseProvider";
import { BaseProvider } from "./BaseProvider";
import messages from "./messages";
import {
  EMITTED_NOTIFICATIONS,
  isValidChainId,
  isValidNetworkVersion,
} from "./utils";

export type StreamProviderOptions = {
  /**
   * The name of the stream used to connect to the wallet.
   */
  jsonRpcStreamName: string;
} & BaseProviderOptions;

export type JsonRpcConnection = {
  events: SafeEventEmitter;
  middleware: JsonRpcMiddleware<JsonRpcParams, Json>;
  stream: Duplex;
};

// readable-stream 3 duplexes lack the public object-mode fields checked by is-stream 4.
function isLegacyDuplexStream(stream: unknown): boolean {
  if (stream === null || typeof stream !== "object") {
    return false;
  }

  const candidate = stream as Record<string, unknown>;
  return (
    typeof candidate.pipe === "function" &&
    candidate.writable !== false &&
    typeof candidate._write === "function" &&
    typeof candidate._writableState === "object" &&
    candidate.readable !== false &&
    typeof candidate._read === "function" &&
    typeof candidate._readableState === "object"
  );
}

/**
 * An abstract EIP-1193 provider wired to some duplex stream via a
 * `json-rpc-middleware-stream` JSON-RPC stream middleware. Implementers must
 * call {@link AbstractStreamProvider._initializeStateAsync} after instantiation
 * to initialize the provider's state.
 */
export abstract class AbstractStreamProvider extends BaseProvider {
  protected _jsonRpcConnection: JsonRpcConnection;

  /**
   * Creates a new AbstractStreamProvider instance.
   *
   * @param connectionStream - A Node.js duplex stream.
   * @param options - An options bag.
   * @param options.jsonRpcStreamName - The name of the internal JSON-RPC stream.
   * @param options.logger - The logging API to use. Default: `console`.
   * @param options.maxEventListeners - The maximum number of event
   * listeners. Default: 100.
   * @param options.rpcMiddleware - The RPC middleware stack to use.
   */
  constructor(
    connectionStream: Duplex,
    {
      jsonRpcStreamName,
      logger = console,
      maxEventListeners = 100,
      rpcMiddleware = [],
    }: StreamProviderOptions
  ) {
    super({ logger, maxEventListeners, rpcMiddleware });

    if (
      !isDuplexStream(connectionStream) &&
      !isLegacyDuplexStream(connectionStream)
    ) {
      throw new Error(messages.errors.invalidDuplexStream());
    }

    // Bind functions to prevent consumers from making unbound calls
    this._handleStreamDisconnect = this._handleStreamDisconnect.bind(this);

    // Set up connectionStream multiplexing
    const mux = new ObjectMultiplex();
    pipeline(
      connectionStream,
      mux as unknown as Duplex,
      connectionStream,
      this._handleStreamDisconnect.bind(this, "QrlWallet")
    );

    // Set up RPC connection
    this._jsonRpcConnection = createStreamMiddleware({
      retryOnMessage: "QRL_WALLET_EXTENSION_CONNECT_CAN_RETRY",
      onResponseReceived: (request, response) =>
        this._recordAccountResponse(request.method, response),
    }) as unknown as JsonRpcConnection;

    // @ts-ignore
    pipeline(
      this._jsonRpcConnection.stream,
      mux.createStream(jsonRpcStreamName) as unknown as Duplex,
      this._jsonRpcConnection.stream,
      this._handleStreamDisconnect.bind(this, "QrlWallet RpcProvider")
    );

    // Wire up the JsonRpcEngine to the JSON-RPC connection stream
    this._rpcEngine.push(this._jsonRpcConnection.middleware);

    // Handle JSON-RPC notifications. Notification names are the QRL
    // wallet's own (`qrlWallet_*` / `QRL_WALLET_STREAM_FAILURE`).
    // Legacy `metamask_*` aliases inherited from the upstream fork
    // were retired prior to first stable release; the only consumer
    // (`qrl-web3-wallet`) never emitted them, so dropping them
    // narrows the public surface without breaking compatibility.
    this._jsonRpcConnection.events.on("notification", (payload) => {
      const { method, params } = payload;
      if (method === "qrlWallet_accountsChanged") {
        this._handleAccountsNotification(params);
      } else if (method === "qrlWallet_chainChanged") {
        this._handleChainChanged(params);
      } else if (EMITTED_NOTIFICATIONS.includes(method)) {
        this.emit("message", {
          type: method,
          data: params,
        });
      } else if (method === "QRL_WALLET_STREAM_FAILURE") {
        connectionStream.destroy(
          new Error(messages.errors.permanentlyDisconnected())
        );
      }
    });
  }

  //====================
  // Private Methods
  //====================

  /**
   * MUST be called by child classes.
   *
   * Calls `qrlWallet_getProviderState` and passes the result to
   * {@link BaseProvider._initializeState}. Logs an error if getting initial state
   * fails. Throws if called after initialization has completed.
   */
  protected async _initializeStateAsync() {
    let initialState: Parameters<BaseProvider["_initializeState"]>[0];

    try {
      initialState = (await this.request({
        method: "qrlWallet_getProviderState",
      })) as Parameters<BaseProvider["_initializeState"]>[0];
    } catch (error) {
      this._log.error(
        "QrlWallet: Failed to get initial state. Please report this bug.",
        error
      );
    }
    this._initializeState(initialState);
  }

  /**
   * Called when connection is lost to critical streams. Emits an 'error' event
   * from the provider with the error message and stack if present.
   *
   * @param streamName - The name of the stream that disconnected.
   * @param error - The error that caused the disconnection.
   * @fires BaseProvider#disconnect - If the provider is not already
   * disconnected.
   */
  // eslint-disable-next-line no-restricted-syntax
  private _handleStreamDisconnect(streamName: string, error: Error | null) {
    let warningMsg = `QrlWallet: Lost connection to "${streamName}".`;
    if (error?.stack) {
      warningMsg += `\n${error.stack}`;
    }

    this._log.warn(warningMsg);
    if (this.listenerCount("error") > 0) {
      this.emit("error", warningMsg);
    }

    this._handleDisconnect(false, error ? error.message : undefined);
  }

  /**
   * Upon receipt of a new chainId and networkVersion, emits corresponding
   * events and sets relevant public state. This class does not have a
   * `networkVersion` property, but we rely on receiving a `networkVersion`
   * with the value of `loading` to detect when the network is changing and
   * a recoverable `disconnect` even has occurred. Child classes that use the
   * `networkVersion` for other purposes must implement additional handling
   * therefore.
   *
   * @fires BaseProvider#chainChanged
   * @param networkInfo - An object with network info.
   * @param networkInfo.chainId - The latest chain ID.
   * @param networkInfo.networkVersion - The latest network ID.
   */
  protected _handleChainChanged({
    chainId,
    networkVersion,
  }: {
    chainId?: string | undefined;
    networkVersion?: string | undefined;
  } = {}) {
    if (!isValidChainId(chainId) || !isValidNetworkVersion(networkVersion)) {
      this._log.error(messages.errors.invalidNetworkParams(), {
        chainId,
        networkVersion,
      });
      return;
    }

    if (networkVersion === "loading") {
      this._handleDisconnect(true);
    } else {
      super._handleChainChanged({ chainId });
    }
  }
}

/**
 * An EIP-1193 provider wired to some duplex stream via a
 * `json-rpc-middleware-stream` JSON-RPC stream middleware. Consumers must
 * call {@link StreamProvider.initialize} after instantiation to complete
 * initialization.
 */
export class StreamProvider extends AbstractStreamProvider {
  /**
   * MUST be called after instantiation to complete initialization.
   *
   * Calls `qrlWallet_getProviderState` and passes the result to
   * {@link BaseProvider._initializeState}. Logs an error if getting initial state
   * fails. Throws if called after initialization has completed.
   */
  async initialize() {
    return this._initializeStateAsync();
  }
}
