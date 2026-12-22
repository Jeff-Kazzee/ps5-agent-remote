"""Prepare the PS5's H.264 stream so a browser can decode it without delay.

A browser needs each key picture to carry its parameter sets (SPS and PPS).
Hardware decoders also hold several pictures back unless the SPS promises that
they arrive in display order. Remote Play video always does, so say so.
"""
from __future__ import annotations

import re

START = re.compile(b"\x00\x00\x00?\x01")
SLICE, KEY, SPS, PPS, DELIMITER = 1, 5, 7, 8, 9
HIGH_PROFILES = {44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 244}


class Bits:
    """Reads an SPS bit by bit. Raises ValueError at the end of the data."""

    def __init__(self, data: bytes):
        self.bits = "".join(f"{byte:08b}" for byte in data.replace(b"\x00\x00\x03", b"\x00\x00"))
        self.at = 0

    def u(self, count: int) -> int:
        end = self.at + count
        if end > len(self.bits):
            raise ValueError("SPS ends early")
        value, self.at = int(self.bits[self.at:end] or "0", 2), end
        return value

    def ue(self) -> int:
        zeros = 0
        while not self.u(1):
            zeros += 1
        return (1 << zeros) - 1 + self.u(zeros)

    def skip_ue(self, count: int) -> None:  # Signed values have the same length.
        for _ in range(count):
            self.ue()


def _ue(value: int) -> str:
    bits = f"{value + 1:b}"
    return "0" * (len(bits) - 1) + bits


def _skip_scaling_lists(r: Bits, count: int) -> None:
    for index in range(count):
        if not r.u(1):
            continue
        last = scale = 8
        for _ in range(16 if index < 6 else 64):
            if scale:
                code = r.ue()
                scale = (last + ((code + 1) // 2 if code % 2 else -(code // 2))) % 256
            last = scale or last


def _skip_hrd(r: Bits) -> None:
    count = r.ue() + 1
    r.u(8)
    for _ in range(count):
        r.skip_ue(2)
        r.u(1)
    r.u(20)


def _skip_vui(r: Bits) -> None:
    """Everything in the VUI before bitstream_restriction_flag."""
    if r.u(1) and r.u(8) == 255:  # aspect ratio
        r.u(32)
    if r.u(1):  # overscan
        r.u(1)
    if r.u(1):  # video signal, colour
        r.u(4)
        if r.u(1):
            r.u(24)
    if r.u(1):  # chroma location
        r.skip_ue(2)
    if r.u(1):  # timing
        r.u(65)
    hrd = 0
    for _ in range(2):
        if r.u(1):
            _skip_hrd(r)
            hrd = 1
    if hrd:
        r.u(1)
    r.u(1)  # pic_struct_present_flag


def in_order(sps: bytes) -> bytes:
    """The same SPS, promising that no picture is reordered.

    An SPS this cannot read comes back unchanged. It still decodes, at worst
    with more delay.
    """
    r = Bits(sps[1:])
    try:
        profile = r.u(8)
        r.u(16)
        r.ue()
        if profile in HIGH_PROFILES:
            chroma = r.ue()
            if chroma == 3:
                r.u(1)
            r.skip_ue(2)
            r.u(1)
            if r.u(1):
                _skip_scaling_lists(r, 12 if chroma == 3 else 8)
        r.ue()
        order = r.ue()
        if order == 0:
            r.ue()
        elif order == 1:
            r.u(1)
            r.skip_ue(2)
            r.skip_ue(r.ue())
        references = r.ue()
        r.u(1)
        r.skip_ue(2)
        if not r.u(1):
            r.u(1)
        r.u(1)
        if r.u(1):
            r.skip_ue(4)
        head = r.bits[:r.at]
        if r.u(1):
            _skip_vui(r)
            head = r.bits[:r.at]
            if r.u(1):
                r.u(1)
                r.skip_ue(4)
                if r.ue() == 0:
                    return sps
        else:
            head += "1" + "0" * 8  # A VUI with nothing else in it.
    except ValueError:
        return sps
    # bitstream_restriction: defaults, then no reordering and the smallest buffer.
    bits = head + "11" + _ue(0) * 2 + _ue(16) * 2 + _ue(0) + _ue(references) + "1"
    bits += "0" * (-len(bits) % 8)
    data = bytes(int(bits[i:i + 8], 2) for i in range(0, len(bits), 8))
    return sps[:1] + re.sub(b"\x00\x00(?=[\x00-\x03])", b"\x00\x00\x03", data)


class Stream:
    """Remembers the parameter sets, and puts them in front of each key picture."""

    def __init__(self):
        self.sets: dict[int, bytes] = {}

    def prepare(self, sample: bytes) -> tuple[bool, bytes] | None:
        """(is it a key picture, data to decode), or None for a sample with no picture."""
        marks = list(START.finditer(sample, 0, 5))
        if marks and marks[0].end() < len(sample) and sample[marks[0].end()] & 31 == SLICE:
            return False, sample  # The usual case. No need to scan it.
        marks = list(START.finditer(sample))
        ends = [mark.start() for mark in marks[1:]] + [len(sample)]
        units = [sample[mark.end():end] for mark, end in zip(marks, ends) if mark.end() < end]
        kinds = {unit[0] & 31 for unit in units}
        for unit in units:
            if unit[0] & 31 == SPS:
                self.sets[SPS] = in_order(unit)
            elif unit[0] & 31 == PPS:
                self.sets[PPS] = unit
        if KEY in kinds and len(self.sets) == 2:
            rest = [unit for unit in units if unit[0] & 31 not in (SPS, PPS, DELIMITER)]
            return True, b"".join(b"\x00\x00\x00\x01" + unit for unit in (self.sets[SPS], self.sets[PPS], *rest))
        return (False, sample) if SLICE in kinds else None
