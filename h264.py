"""Prepare the PS5's H.264 stream so a browser can decode it.

A browser needs each key picture to carry its parameter sets (SPS and PPS). The
PS5 sends them only once, on their own, when a session starts.
"""
from __future__ import annotations

import re

START = re.compile(b"\x00\x00\x00?\x01")
SLICE, KEY, SPS, PPS, DELIMITER = 1, 5, 7, 8, 9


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
            if unit[0] & 31 in (SPS, PPS):
                self.sets[unit[0] & 31] = unit
        if KEY in kinds and len(self.sets) == 2:
            rest = [unit for unit in units if unit[0] & 31 not in (SPS, PPS, DELIMITER)]
            return True, b"".join(b"\x00\x00\x00\x01" + unit for unit in (self.sets[SPS], self.sets[PPS], *rest))
        return (False, sample) if SLICE in kinds else None
