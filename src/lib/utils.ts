"use strict"

export interface DataPack<
  T,
  R extends string | ArrayBufferLike | Blob | ArrayBufferView
> {
  encode(value: T): R;
  decode(value: R): T;
}

export type WebSocketData = string | ArrayBuffer

export class DefaultDataPack implements DataPack<Object, WebSocketData>
{
    encode(value: Object): string
    {
        return JSON.stringify(value)
    }

    decode(value: WebSocketData): Object
    {
        return JSON.parse(typeof value === "string" ? value : new TextDecoder().decode(value))
    }
}
