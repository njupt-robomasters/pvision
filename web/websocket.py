"""最小 RFC 6455 服务端实现：握手与帧编解码。

只覆盖网页用到的部分：文本 JSON、二进制附件、ping/pong 与关闭帧。
服务端发出的帧不掩码，客户端帧必须掩码。
"""
import base64
import hashlib
import struct

GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
CONTINUATION, TEXT, BINARY, CLOSE, PING, PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA
MAX_PAYLOAD = 16 * 1024 * 1024


class ProtocolError(Exception):
    """对端帧不符合 RFC 6455，连接应当关闭。"""


def accept_key(key):
    """Sec-WebSocket-Accept：客户端 key 拼固定 GUID 后取 SHA-1，再 base64。"""
    return base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()


def encode(opcode, payload=b''):
    header = bytearray([0x80 | opcode])
    size = len(payload)
    if size < 126:
        header.append(size)
    elif size < 65536:
        header.append(126)
        header += struct.pack('>H', size)
    else:
        header.append(127)
        header += struct.pack('>Q', size)
    return bytes(header) + payload


def text(message):
    return encode(TEXT, message.encode())


def binary(payload):
    return encode(BINARY, payload)


def close(code=1000):
    return encode(CLOSE, struct.pack('>H', code))


class Reader:
    """按帧读取一条连接；分片消息重组，ping 就地回 pong。"""

    def __init__(self, connection):
        self.connection = connection
        self.buffer = bytearray()

    def readable(self):
        return bool(self.buffer)

    def fill(self, size):
        while len(self.buffer) < size:
            chunk = self.connection.recv(max(65536, size - len(self.buffer)))
            if not chunk:
                raise ConnectionError('对端关闭连接')
            self.buffer += chunk

    def frame(self):
        self.fill(2)
        fin = bool(self.buffer[0] & 0x80)
        opcode = self.buffer[0] & 0x0F
        if not self.buffer[1] & 0x80:
            raise ProtocolError('客户端帧未加掩码')
        size = self.buffer[1] & 0x7F
        offset = 2
        if size == 126:
            self.fill(4)
            size = struct.unpack('>H', self.buffer[2:4])[0]
            offset = 4
        elif size == 127:
            self.fill(10)
            size = struct.unpack('>Q', self.buffer[2:10])[0]
            offset = 10
        if size > MAX_PAYLOAD:
            raise ProtocolError('帧过大')
        self.fill(offset + 4 + size)
        mask = self.buffer[offset:offset + 4]
        payload = bytearray(self.buffer[offset + 4:offset + 4 + size])
        del self.buffer[:offset + 4 + size]
        for index in range(size):
            payload[index] ^= mask[index & 3]
        return fin, opcode, bytes(payload)

    def message(self):
        """读一条完整消息，返回 (opcode, payload)；关闭帧原样返回 CLOSE。"""
        opcode, data = None, bytearray()
        while True:
            fin, kind, payload = self.frame()
            if kind == PONG:
                continue
            if kind == PING:
                self.connection.sendall(encode(PONG, payload))
                continue
            if kind == CLOSE:
                return CLOSE, payload
            if kind == CONTINUATION:
                if opcode is None:
                    raise ProtocolError('分片消息缺少起始帧')
                data += payload
            else:
                if opcode is not None:
                    raise ProtocolError('上一帧尚未收完')
                opcode, data = kind, bytearray(payload)
            if fin:
                return opcode, bytes(data)
