"""PUBLIC_BASE_URL resolution: explicit config, request Host, and LAN IPv4 fallback."""

from __future__ import annotations

import ipaddress

import pytest

from app import config


def test_explicit_public_base_url_wins_over_request_and_detection() -> None:
    assert (
        config.resolve_public_base_url(
            "  http://192.168.1.23:8000/  ",
            scheme="http",
            host="127.0.0.1",
            port=8000,
            lan_ipv4="10.0.0.9",
        )
        == "http://192.168.1.23:8000"
    )


def test_non_loopback_request_host_is_used_before_detection() -> None:
    assert (
        config.resolve_public_base_url(
            "",
            scheme="https",
            host="race.example.com",
            port=443,
            lan_ipv4="10.0.0.9",
        )
        == "https://race.example.com:443"
    )


def test_loopback_request_host_falls_back_to_detected_lan_ipv4(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(config, "detect_lan_ipv4", lambda: "192.168.1.50")
    assert (
        config.resolve_public_base_url("", scheme="http", host="127.0.0.1", port=8000)
        == "http://192.168.1.50:8000"
    )


def test_loopback_without_detection_keeps_request_host_and_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(config, "detect_lan_ipv4", lambda: None)
    assert (
        config.resolve_public_base_url("", scheme="http", host="127.0.0.1", port=8000)
        == "http://127.0.0.1:8000"
    )


def test_host_without_port_omits_port() -> None:
    assert (
        config.resolve_public_base_url(
            "", scheme="https", host="race.example.com", port=None
        )
        == "https://race.example.com"
    )


def test_is_loopback_host_recognises_literals_and_localhost() -> None:
    assert config.is_loopback_host("127.0.0.1")
    assert config.is_loopback_host("::1")
    assert config.is_loopback_host("localhost")
    assert config.is_loopback_host("")
    assert not config.is_loopback_host("192.168.1.23")
    assert not config.is_loopback_host("race.example.com")


def test_detect_lan_ipv4_returns_non_loopback_ipv4_when_available() -> None:
    detected = config.detect_lan_ipv4()
    if detected is None:
        pytest.skip("no non-loopback IPv4 on this host")
    address = ipaddress.ip_address(detected)
    assert address.version == 4
    assert not address.is_loopback
