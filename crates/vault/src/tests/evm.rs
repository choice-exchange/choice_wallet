// Injective EVM: typed data and personal_sign against viem, own sends, Choice swaps and
// their exact approvals.

use super::*;

#[test]
fn injective_typed_data_matches_viem() {
    for c in vectors("eip712_v2")["cases"].as_array().unwrap() {
        let chain = if c["expect"]["chain_id"] == "injective-1" {
            "eip155:1776"
        } else {
            "eip155:1439"
        };
        let request = json!({ "evm_typed_data": {
            "chain": chain,
            "signer": "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
            "typed_data": c["typed_data"],
        }});
        let d = ok("decode", json!({ "request": request }));
        assert!(d["display"]["injective_tx"]["messages"].is_array(), "{}", c["name"]);
        let signed = approve_and_sign(&request, account(0));
        assert_eq!(signed["signature"], c["signature"], "{}", c["name"]);
    }
}

/// F1: Injective's domain on Ethereum's chain ID (which Injective accepts) is the same Cosmos
/// tx, so it is decoded and graded on the Ethereum entry too, and refused off Injective's
/// networks.
#[test]
fn injective_typed_data_is_decoded_on_every_chain_of_its_network() {
    let cases = vectors("eip712_v2");
    let case = |name: &str, chain_id: &str| {
        let c = cases["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap();
        let mut td: Value = serde_json::from_str(c["typed_data"].as_str().unwrap()).unwrap();
        td["domain"]["chainId"] = chain_id.into();
        td.to_string()
    };
    let request = |chain: &str, td: String| {
        json!({ "evm_typed_data": {
            "chain": chain,
            "signer": "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
            "typed_data": td,
        }})
    };
    let grants = case("mainnet_grants_and_admin_changes", "0x1");
    let d = ok("decode", json!({ "request": request("eip155:1", grants.clone()) }));
    assert!(d["display"]["injective_tx"]["messages"].is_array(), "{d}");
    assert_eq!(
        (d["risk"]["level"].as_str(), d["risk"]["confirm"].as_str()),
        (Some("red"), Some("GRANT")),
        "{}",
        d["risk"]
    );
    let testnet = case("testnet_bank_to_cw20", "0xaa36a7");
    let d = ok("decode", json!({ "request": request("eip155:11155111", testnet) }));
    assert!(d["display"]["injective_tx"]["messages"].is_array(), "{d}");

    // On a chain the user added, Injective's domain is refused whatever its chain ID.
    assert_eq!(
        code("decode", json!({ "request": request("eip155:56", grants) })),
        "invalid"
    );
    let on_56 = case("mainnet_grants_and_admin_changes", "0x38");
    assert_eq!(
        code("decode", json!({ "request": request("eip155:56", on_56) })),
        "invalid"
    );

    // Legacy (v1) Injective typed data is refused on Ethereum, as on Injective EVM.
    let legacy = json!({
        "types": {
            "EIP712Domain": [
                { "name": "name", "type": "string" }, { "name": "version", "type": "string" },
                { "name": "chainId", "type": "uint256" }, { "name": "verifyingContract", "type": "string" },
                { "name": "salt", "type": "string" },
            ],
            "Tx": [
                { "name": "account_number", "type": "string" }, { "name": "chain_id", "type": "string" },
                { "name": "memo", "type": "string" }, { "name": "sequence", "type": "string" },
            ],
        },
        "primaryType": "Tx",
        "domain": { "name": "Injective Web3", "version": "1.0.0", "chainId": 1,
                    "verifyingContract": "cosmos", "salt": "0" },
        "message": { "account_number": "1", "chain_id": "injective-1", "memo": "", "sequence": "0" },
    });
    for chain in ["eip155:1", "eip155:1776"] {
        assert_eq!(
            code("decode", json!({ "request": request(chain, legacy.to_string()) })),
            "invalid",
            "{chain}"
        );
    }
}

#[test]
fn generic_typed_data_must_be_for_the_connected_chain() {
    let td = json!({
        "types": {
            "EIP712Domain": [{ "name": "name", "type": "string" }, { "name": "chainId", "type": "uint256" }],
            "Hello": [{ "name": "text", "type": "string" }],
        },
        "primaryType": "Hello",
        "domain": { "name": "Some Dapp", "chainId": 1 },
        "message": { "text": "hi" },
    });
    let request = |chain_id: u64| {
        let mut td = td.clone();
        td["domain"]["chainId"] = chain_id.into();
        json!({ "evm_typed_data": {
            "chain": "eip155:1776",
            "signer": "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
            "typed_data": td.to_string(),
        }})
    };
    assert_eq!(code("decode", json!({ "request": request(1) })), "invalid");
    let d = ok("decode", json!({ "request": request(1776) }));
    assert_eq!(d["display"]["primary_type"], "Hello");
    assert!(d["display"]["injective_tx"].is_null());
}

#[test]
fn own_evm_sends_match_viem() {
    let v = vectors("eip1559");
    for c in v["cases"].as_array().unwrap() {
        let b = &c["build"];
        let chain = format!("eip155:{}", c["chain_id"]);
        let mut params = json!({
            "chain": chain,
            "from": v["from"],
            "to": b["to"],
            "amount": if b["kind"] == "native" { &b["value"] } else { &b["amount"] },
            "nonce": c["nonce"],
            "gas_limit": c["gas_limit"],
            "max_fee_per_gas": c["max_fee_per_gas"],
            "max_priority_fee_per_gas": c["max_priority_fee_per_gas"],
        });
        if b["kind"] == "erc20" {
            params["token"] = b["token"].clone();
        }
        let request = ok("build_evm", params)["request"].clone();
        let d = ok("decode", json!({ "request": request }));
        let expected_call = if b["kind"] == "native" {
            "transfer"
        } else {
            "erc20_transfer"
        };
        assert_eq!(d["display"]["call"]["type"], expected_call, "{}", c["name"]);
        let signed = approve_and_sign(&request, account(0));
        assert_eq!(signed["raw"], c["raw"], "{}", c["name"]);
        assert_eq!(signed["hash"], c["hash"], "{}", c["name"]);
    }
    // A dapp request from another account can't be signed by account 0.
    let mut request = ok(
        "build_evm",
        json!({
            "chain": "eip155:1776", "from": v["from"], "to": v["from"], "amount": "1",
            "nonce": 0, "gas_limit": 21000, "max_fee_per_gas": "1", "max_priority_fee_per_gas": "1",
        }),
    )["request"]
        .clone();
    request["evm_transaction"]["tx"]["from"] = "0x0000000000000000000000000000000000000001".into();
    let (_, secret, unlock_key) = wallet();
    let digest = ok("decode", json!({ "request": request }))["digest"].clone();
    let err = code(
        "sign",
        json!({ "secret": secret, "wallet": "w1", "unlock_key": unlock_key, "account": account(0), "request": request, "digest": digest }),
    );
    assert_eq!(err, "wrong_account");
}

#[test]
fn personal_sign_matches_viem_and_checks_sign_in() {
    let v = vectors("personal");
    for c in v["cases"].as_array().unwrap() {
        let request = json!({ "evm_personal_sign": {
            "chain": "eip155:1776", "signer": v["signer"], "message": c["message_hex"],
        }});
        let signed = approve_and_sign(&request, account(0));
        assert_eq!(signed["signature"], c["signature"], "{}", c["name"]);
    }
    let raw = v["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "raw_32_bytes")
        .unwrap();
    let request =
        json!({ "evm_personal_sign": { "chain": "eip155:1776", "signer": v["signer"], "message": raw["message_hex"] }});
    assert_eq!(ok("decode", json!({ "request": request }))["risk"]["level"], "red");

    let siwe = v["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "siwe")
        .unwrap();
    let request = json!({ "evm_personal_sign": { "chain": "eip155:1776", "signer": v["signer"], "message": siwe["message_hex"] }});
    let at = |origin: &str| {
        let d = ok(
            "decode",
            json!({ "request": request, "context": { "origin": origin, "origin_known": true } }),
        );
        d["risk"]["findings"][0]["rule"].as_str().unwrap().to_owned()
    };
    assert_eq!(at("https://example.org"), "sign_in");
    assert_eq!(at("https://example-login.org"), "sign_in_wrong_site");
    // Plain text is shown as text.
    let text = json!({ "evm_personal_sign": { "chain": "eip155:1776", "signer": v["signer"], "message": "hello" }});
    assert_eq!(ok("decode", json!({ "request": text }))["display"]["text"], "hello");
}

#[test]
fn own_choice_swap_builds_decodes_and_signs() {
    let c = choice_route("m-inj-usdt");
    let me = c["api"]["recipient"].as_str().unwrap();
    let swap = |from: &str, value: &str| {
        evm_params(
            "eip155:1776",
            from,
            c["to"].as_str().unwrap(),
            value,
            json!({ "type": "swap", "data": c["data"] }),
        )
    };
    let request = ok("build_evm", swap(me, c["value"].as_str().unwrap()))["request"].clone();
    assert_eq!(request["evm_transaction"]["tx"]["data"], c["data"]);
    let d = ok("decode", json!({ "request": request }));
    let call = &d["display"]["call"];
    assert_eq!(call["type"], "swap");
    assert_eq!(call["executor"], "aggregator");
    assert_eq!(call["token_in"], "0x0000000000000000000000000000000000000000");
    assert_eq!(call["token_out"], "0x88f7F2b685F9692caf8c478f5BADF09eE9B1Cc13");
    assert_eq!(call["minimum_out"], "8145811");
    assert_eq!(call["recipient"], me);
    assert_eq!(call["venues"][0]["venue"], "Solidly");
    assert_eq!(d["risk"]["level"], "info");
    assert_eq!(rules_of(&d), ["swap"]);
    assert!(approve_and_sign(&request, account(0))["raw"].is_string());

    // Refused: paying someone else, INJ that doesn't match, a contract that isn't Choice's,
    // and calldata that isn't a swap.
    assert_eq!(
        code(
            "build_evm",
            swap(
                "0x9d8A62f656a8d1615C1294fd71e9CFb3E4855A4F",
                c["value"].as_str().unwrap()
            )
        ),
        "bad_request"
    );
    assert_eq!(code("build_evm", swap(me, "1")), "bad_request");
    let elsewhere = evm_params(
        "eip155:1776",
        me,
        "0x4444444444444444444444444444444444444444",
        "0",
        json!({ "type": "swap", "data": c["data"] }),
    );
    assert_eq!(code("build_evm", elsewhere), "bad_request");
    let junk = evm_params(
        "eip155:1776",
        me,
        c["to"].as_str().unwrap(),
        "0",
        json!({ "type": "swap", "data": "0xddab6e8d00" }),
    );
    assert_eq!(code("build_evm", junk), "bad_request");

    // The router on testnet: an ERC20 in, so no INJ sent.
    let t = choice_route("t-winj-usdt");
    let r = ok(
        "build_evm",
        evm_params(
            "eip155:1439",
            me,
            t["to"].as_str().unwrap(),
            "0",
            json!({ "type": "swap", "data": t["data"] }),
        ),
    )["request"]
        .clone();
    let d = ok("decode", json!({ "request": r }));
    assert_eq!(d["display"]["call"]["executor"], "router");
    assert_eq!(rules_of(&d), ["swap"]);
}

/// Run-8: Permit2 sits at one address on every chain, so its approve shows its token and
/// amount on Base as on Injective EVM, and a site's over what the account holds is red there.
#[test]
fn a_sites_permit2_approve_on_base() {
    use choice_wallet_core::{EthAddress, hexutil};
    use choice_wallet_evm::U256;
    let me = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
    let token = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    let spender = EthAddress::from_bytes([0x33; 20]);
    let data = choice_wallet_injective::choice::permit2_approve_calldata(
        &EthAddress::parse_hex(token).unwrap(),
        &spender,
        U256::from_u128(5_000_000),
        1_800_000_000,
    )
    .unwrap();
    let request = json!({ "evm_transaction": { "chain": "eip155:8453", "tx": {
        "type": "0x2", "chainId": "0x2105", "from": me, "to": "0x000000000022D473030F116dDEE9F6B43aC78BA3",
        "value": "0x0", "data": format!("0x{}", hexutil::encode(&data)),
        "nonce": "0x0", "gas": "0x30d40", "maxFeePerGas": "0x1", "maxPriorityFeePerGas": "0x0",
    } } });
    let site =
        |held: &str| json!({ "origin": "https://app.example", "origin_known": true, "balances": { token: held } });
    let d = ok("decode", json!({ "request": request, "context": site("4999999") }));
    assert_eq!(
        (
            &d["display"]["call"]["type"],
            &d["display"]["call"]["token"],
            &d["display"]["call"]["amount"]
        ),
        (&json!("permit2_approve"), &json!(token), &json!("5000000"))
    );
    assert_eq!(d["risk"]["level"], "red");
    assert_eq!(rules_of(&d)[0], "allowance_over_balance");
    let d = ok("decode", json!({ "request": request, "context": site("5000000") }));
    assert_eq!(
        (d["risk"]["level"].as_str(), rules_of(&d)[0].as_str()),
        (Some("amber"), "permit2_limited")
    );
}

#[test]
fn own_swap_approvals_are_exact() {
    let me = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
    let usdt = "0x88f7F2b685F9692caf8c478f5BADF09eE9B1Cc13";
    let permit2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
    let aggregator = "0xa705d0D5f549Af25024038dc575E3074B9Bd37c9";
    // approve(Permit2, 5 USDT) on the token.
    let r = ok(
        "build_evm",
        evm_params("eip155:1776", me, usdt, "5000000", json!({ "type": "approve" })),
    )["request"]
        .clone();
    let d = ok("decode", json!({ "request": r }));
    assert_eq!(
        d["display"]["call"],
        json!({ "type": "approve", "spender": permit2, "amount": "5000000" })
    );
    // Unvouched, the same bytes on an ERC721 would let Permit2 take NFT #5000000 (review-3);
    // the host vouches for the swap's input as an ERC20.
    assert!(
        d["risk"]["findings"][0]["message"]
            .as_str()
            .is_some_and(|m| m.contains("NFT #5000000"))
    );
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "erc20_contracts": [usdt] } }),
    );
    // The wallet's own step, capped: said, not warned of.
    assert_eq!(
        d["risk"]["findings"][0]["message"],
        "Lets Permit2 move up to this amount of this token."
    );
    assert_eq!(d["risk"]["level"], "info");
    // The same from a site: a warning.
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "erc20_contracts": [usdt], "origin": "https://app.example", "origin_known": true } }),
    );
    assert_eq!(
        d["risk"]["findings"][0]["message"],
        "Permit2 could spend this token up to the amount shown."
    );
    assert_eq!(d["risk"]["level"], "amber");
    assert!(approve_and_sign(&r, account(0))["raw"].is_string());
    // Permit2.approve(USDT, aggregator, 5 USDT, an hour).
    let p2 = |to: &str, spender: &str, amount: &str| {
        evm_params(
            "eip155:1776",
            me,
            to,
            amount,
            json!({ "type": "permit2_approve", "token": usdt, "spender": spender, "expiration": 1_800_000_000u64 }),
        )
    };
    let r = ok("build_evm", p2(permit2, aggregator, "5000000"))["request"].clone();
    let d = ok("decode", json!({ "request": r }));
    assert_eq!(d["display"]["call"]["type"], "permit2_approve");
    assert_eq!(d["display"]["call"]["spender"], aggregator);
    assert_eq!(rules_of(&d), ["permit2_limited"]);
    assert_eq!(
        d["risk"]["findings"][0]["message"],
        "Lets Choice's aggregator take up to this amount through Permit2, for a short time."
    );
    assert_eq!(d["risk"]["level"], "info");
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "origin": "https://app.example", "origin_known": true } }),
    );
    assert_eq!(d["risk"]["level"], "amber");
    assert!(
        d["risk"]["findings"][0]["message"]
            .as_str()
            .unwrap()
            .starts_with("Choice's aggregator could spend")
    );
    // Never unlimited, never for anyone but Choice's executors, only at Permit2.
    let unlimited = "1267650600228229401496703205376";
    assert_eq!(
        code(
            "build_evm",
            evm_params("eip155:1776", me, usdt, unlimited, json!({ "type": "approve" }))
        ),
        "bad_request"
    );
    assert_eq!(
        code(
            "build_evm",
            evm_params("eip155:1776", me, usdt, "0", json!({ "type": "approve" }))
        ),
        "bad_request"
    );
    assert_eq!(
        code(
            "build_evm",
            p2(permit2, "0x4444444444444444444444444444444444444444", "5")
        ),
        "bad_request"
    );
    assert_eq!(code("build_evm", p2(usdt, aggregator, "5")), "bad_request");
    assert_eq!(code("build_evm", p2(permit2, aggregator, unlimited)), "bad_request");
}

#[test]
fn turbo_swap_approvals_are_for_all_of_it_and_only_to_permit2_and_choice() {
    let me = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
    let usdt = "0x88f7F2b685F9692caf8c478f5BADF09eE9B1Cc13";
    let permit2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
    let aggregator = "0xa705d0D5f549Af25024038dc575E3074B9Bd37c9";
    let max256 = "115792089237316195423570985008687907853269984665640564039457584007913129639935";
    let max160 = "1461501637330902918203684832716283019655932542975";
    let turbo_approve = |amount: &str| {
        evm_params(
            "eip155:1776",
            me,
            usdt,
            amount,
            json!({ "type": "approve", "turbo": true }),
        )
    };
    let r = ok("build_evm", turbo_approve(max256))["request"].clone();
    // With Turbo on, the wallet's own: said, not warned of.
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "erc20_contracts": [usdt], "turbo_until": 1_800_000_000 } }),
    );
    assert_eq!(rules_of(&d), ["turbo_allowance"]);
    assert_eq!(d["risk"]["level"], "info");
    // Without the setting, or from a site, all of a token is red as ever.
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "erc20_contracts": [usdt] } }),
    );
    assert_eq!(d["risk"]["level"], "red");
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "erc20_contracts": [usdt], "turbo_until": 1_800_000_000, "origin": "https://app.example", "origin_known": true } }),
    );
    assert_eq!(d["risk"]["level"], "red");
    // Anyone else Permit2 lets spend the token could take it all: red, Turbo or not.
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "erc20_contracts": [usdt], "turbo_until": 1_800_000_000, "permit2_spenders": ["0x4444444444444444444444444444444444444444"] } }),
    );
    assert_eq!(d["risk"]["level"], "red");
    // Only all of it: a Turbo approval of part is refused.
    assert_eq!(code("build_evm", turbo_approve("5000000")), "bad_request");
    let p2 = |spender: &str, amount: &str, expiration: u64| {
        evm_params(
            "eip155:1776",
            me,
            permit2,
            amount,
            json!({ "type": "permit2_approve", "token": usdt, "spender": spender, "expiration": expiration, "turbo": true }),
        )
    };
    let r = ok("build_evm", p2(aggregator, max160, 1_800_000_000))["request"].clone();
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "turbo_until": 1_800_000_000 } }),
    );
    assert_eq!(rules_of(&d), ["permit2_turbo"]);
    assert_eq!(d["risk"]["level"], "info");
    assert!(
        d["risk"]["findings"][0]["message"]
            .as_str()
            .unwrap()
            .contains("until 2027-01-15"),
        "{}",
        d["risk"]["findings"][0]["message"]
    );
    // Past Turbo's end, or from a site: all of it is red, as without Turbo.
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "turbo_until": 1_799_999_999 } }),
    );
    assert_eq!(d["risk"]["level"], "red");
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "turbo_until": 1_800_000_000, "origin": "https://app.example", "origin_known": true } }),
    );
    assert_eq!(d["risk"]["level"], "red");
    // Until it's revoked: said so, and only while Turbo has no end either.
    let r = ok("build_evm", p2(aggregator, max160, (1 << 48) - 1))["request"].clone();
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "turbo_until": 1_800_000_000 } }),
    );
    assert_eq!(d["risk"]["level"], "red");
    let d = ok(
        "decode",
        json!({ "request": r, "context": { "turbo_until": (1u64 << 48) - 1 } }),
    );
    assert!(
        d["risk"]["findings"][0]["message"]
            .as_str()
            .unwrap()
            .ends_with("until you revoke it.")
    );
    let d = ok("decode", json!({ "request": r }));
    assert_eq!(d["risk"]["level"], "red");
    // Never for the position manager or anyone else, never part of it.
    assert_eq!(
        code(
            "build_evm",
            p2("0x97Bd3c29ad3826bcA9f548847f3734B10751841F", max160, 1_800_000_000)
        ),
        "bad_request"
    );
    assert_eq!(
        code(
            "build_evm",
            p2("0x4444444444444444444444444444444444444444", max160, 1_800_000_000)
        ),
        "bad_request"
    );
    assert_eq!(
        code("build_evm", p2(aggregator, "5000000", 1_800_000_000)),
        "bad_request"
    );
}

#[test]
fn own_position_decreases_pay_the_sender() {
    let me = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
    let pm = "0x97Bd3c29ad3826bcA9f548847f3734B10751841F";
    let winj = "0x0000000088827d2d103ee2d9A6b781773AE03FfB";
    let usdc = "0xa00C59fF5a080D2b954d0c75e46E22a0c371235a";
    let dec = |liquidity: &str, min0: &str, min1: &str| json!({ "type": "cl_decrease", "token_id": "77", "liquidity": liquidity, "amount0_min": min0, "amount1_min": min1, "currency0": winj, "currency1": usdc, "deadline": 1_893_456_000u64 });
    // Fees only.
    let r = ok("build_evm", evm_params("eip155:1776", me, pm, "0", dec("0", "0", "0")))["request"].clone();
    let d = ok("decode", json!({ "request": r }));
    assert_eq!(
        d["display"]["call"],
        json!({ "type": "cl_decrease", "token_id": "77", "liquidity": "0", "amount0_min": "0", "amount1_min": "0", "currency0": winj, "currency1": usdc, "recipient": me, "deadline": "1893456000" })
    );
    assert_eq!(rules_of(&d), ["position_decrease"]);
    assert_eq!(d["risk"]["level"], "info");
    assert!(approve_and_sign(&r, account(0))["raw"].is_string());
    // Half the liquidity, with a floor on each token.
    let r = ok(
        "build_evm",
        evm_params(
            "eip155:1776",
            me,
            pm,
            "0",
            dec("287319693021", "120000000000000000", "650000"),
        ),
    )["request"]
        .clone();
    let d = ok("decode", json!({ "request": r }));
    assert_eq!(d["display"]["call"]["liquidity"], "287319693021");
    assert_eq!(d["display"]["call"]["amount1_min"], "650000");
    assert_eq!(rules_of(&d), ["position_decrease"]);
    // Only at Choice's manager, on Injective, with no INJ.
    assert_eq!(
        code(
            "build_evm",
            evm_params("eip155:1776", me, usdc, "0", dec("0", "0", "0"))
        ),
        "bad_request"
    );
    assert_eq!(
        code("build_evm", evm_params("eip155:1776", me, pm, "1", dec("0", "0", "0"))),
        "bad_request"
    );
    assert_eq!(
        code("build_evm", evm_params("eip155:1439", me, pm, "0", dec("0", "0", "0"))),
        "bad_request"
    );
    assert_eq!(
        code(
            "build_evm",
            evm_params(
                "eip155:1776",
                me,
                pm,
                "0",
                dec("1", "340282366920938463463374607431768211456", "0")
            )
        ),
        "bad_request"
    );
    // A removal without a floor, or a pool of one token twice.
    assert_eq!(
        code(
            "build_evm",
            evm_params("eip155:1776", me, pm, "0", dec("1000", "0", "0"))
        ),
        "bad_request"
    );
    let same = json!({ "type": "cl_decrease", "token_id": "77", "liquidity": "0", "amount0_min": "0", "amount1_min": "0", "currency0": usdc, "currency1": usdc, "deadline": 1_893_456_000u64 });
    assert_eq!(
        code("build_evm", evm_params("eip155:1776", me, pm, "0", same)),
        "bad_request"
    );
}

#[test]
fn own_position_increases_and_their_approvals() {
    let me = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
    let pm = "0x97Bd3c29ad3826bcA9f548847f3734B10751841F";
    let permit2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
    let winj = "0x0000000088827d2d103ee2d9A6b781773AE03FfB";
    let usdc = "0xa00C59fF5a080D2b954d0c75e46E22a0c371235a";
    let inc = |liquidity: &str, c0: &str| json!({ "type": "cl_increase", "token_id": "77", "liquidity": liquidity, "amount0_max": "100000000000000000", "amount1_max": "540000", "currency0": c0, "currency1": usdc, "deadline": 1_893_456_000u64 });
    let r = ok(
        "build_evm",
        evm_params("eip155:1776", me, pm, "0", inc("100000000000", winj)),
    )["request"]
        .clone();
    let d = ok("decode", json!({ "request": r }));
    assert_eq!(
        d["display"]["call"],
        json!({ "type": "cl_increase", "token_id": "77", "liquidity": "100000000000", "amount0_max": "100000000000000000", "amount1_max": "540000", "currency0": winj, "currency1": usdc, "deadline": "1893456000" })
    );
    assert_eq!(rules_of(&d), ["position_increase"]);
    assert!(approve_and_sign(&r, account(0))["raw"].is_string());
    // Permit2 may let the manager spend, for the exact amount.
    let p2 = evm_params(
        "eip155:1776",
        me,
        permit2,
        "540000",
        json!({ "type": "permit2_approve", "token": usdc, "spender": pm, "expiration": 1_800_000_000u64 }),
    );
    let d = ok("decode", json!({ "request": ok("build_evm", p2)["request"] }));
    assert_eq!(rules_of(&d), ["permit2_limited"]);
    // No liquidity, INJ itself, INJ attached, or another contract: refused.
    assert_eq!(
        code("build_evm", evm_params("eip155:1776", me, pm, "0", inc("0", winj))),
        "bad_request"
    );
    assert_eq!(
        code(
            "build_evm",
            evm_params(
                "eip155:1776",
                me,
                pm,
                "0",
                inc("1", "0x0000000000000000000000000000000000000000")
            )
        ),
        "bad_request"
    );
    assert_eq!(
        code("build_evm", evm_params("eip155:1776", me, pm, "1", inc("1", winj))),
        "bad_request"
    );
    assert_eq!(
        code("build_evm", evm_params("eip155:1776", me, usdc, "0", inc("1", winj))),
        "bad_request"
    );
}

#[test]
fn an_added_chain_is_known_by_its_id_alone() {
    // BNB Smart Chain (56) isn't built in: a send there decodes as an added chain's, with no
    // name or symbol of the vault's, and signs for chain 56.
    let from = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
    let build = |chain: &str| {
        json!({
            "chain": chain, "from": from, "to": "0x9d8A62f656a8d1615C1294fd71e9CFb3E4855A4F", "amount": "1000",
            "nonce": 0, "gas_limit": 21000, "max_fee_per_gas": "3000000000", "max_priority_fee_per_gas": "1000000000",
        })
    };
    let request = ok("build_evm", build("eip155:56"))["request"].clone();
    let d = ok("decode", json!({ "request": request }));
    assert_eq!(d["display"]["chain"], "eip155:56");
    assert_eq!(
        d["display"]["network"],
        json!({ "name": "", "symbol": "", "decimals": 18, "added": true })
    );
    assert_eq!(d["display"]["call"]["type"], "transfer");
    let signed = approve_and_sign(&request, account(0));
    // EIP-1559: 0x02, the list's two-byte header, then the chain ID (56 = 0x38) first.
    let raw = signed["raw"].as_str().unwrap();
    assert!(raw.starts_with("0x02f8") && &raw[8..10] == "38", "{raw}");
    // A built-in chain stays itself.
    let base = ok(
        "decode",
        json!({ "request": ok("build_evm", build("eip155:8453"))["request"] }),
    );
    assert_eq!(base["display"]["network"]["added"], false);
    // Only plain decimal IDs from 1 to MetaMask's highest.
    for bad in [
        "eip155:0",
        "eip155:056",
        "eip155:4503599627370477",
        "eip155:",
        "eip155:5x",
        "eip155:-1",
    ] {
        assert_eq!(code("build_evm", build(bad)), "unknown_chain", "{bad}");
    }
    // Typed data there must be for that chain.
    let td = json!({
        "types": { "EIP712Domain": [{ "name": "chainId", "type": "uint256" }], "Hello": [{ "name": "text", "type": "string" }] },
        "primaryType": "Hello",
        "domain": { "chainId": 1 },
        "message": { "text": "hi" },
    });
    let typed = |td: &Value| json!({ "evm_typed_data": { "chain": "eip155:56", "signer": from, "typed_data": td.to_string() } });
    assert_eq!(code("decode", json!({ "request": typed(&td) })), "invalid");
    let mut on56 = td.clone();
    on56["domain"]["chainId"] = 56.into();
    ok("decode", json!({ "request": typed(&on56) }));
}

#[test]
fn own_revokes_build_on_any_evm_chain_and_read_as_revokes() {
    let me = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
    let permit2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
    let token = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    let nft = "0x4444444444444444444444444444444444444444";
    let spender = "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB";
    let cases = [
        (
            token,
            json!({ "type": "erc20_revoke", "spender": spender }),
            "allowance_revoke",
        ),
        (
            nft,
            json!({ "type": "nft_revoke_all", "operator": spender }),
            "nft_approval_revoke",
        ),
        (nft, json!({ "type": "nft_revoke", "token_id": "7" }), "approval_clear"),
        (
            permit2,
            json!({ "type": "permit2_revoke", "token": token, "spender": spender }),
            "allowance_revoke",
        ),
        // Run-4: permits signed before a revoke, cancelled; every Seaport order, cancelled.
        (
            permit2,
            json!({ "type": "permit2_cancel_permits", "token": token, "spender": spender, "nonce": "65535" }),
            "permit2_cancel",
        ),
        // Run-5: one-off transfer permits signed here, cancelled by their nonces' bits.
        (
            permit2,
            json!({ "type": "permit2_cancel_transfers", "word": "3", "mask": "5" }),
            "permit2_cancel_transfers",
        ),
        (
            "0x0000000000000068F116a894984e2DB1123eB395",
            json!({ "type": "seaport_cancel_all" }),
            "seaport_cancel",
        ),
        // An Aave debt token's borrow allowance, vouched for like an ERC20 revoke's token.
        (
            token,
            json!({ "type": "borrow_revoke", "delegatee": spender }),
            "credit_delegation_revoke",
        ),
    ];
    for chain in ["eip155:1776", "eip155:8453"] {
        for (to, call, rule) in &cases {
            let r = ok("build_evm", evm_params(chain, me, to, "0", call.clone()))["request"].clone();
            // The host vouches for the token of its own ERC20 revoke (an allowance it listed).
            let d = ok(
                "decode",
                json!({ "request": r, "context": { "erc20_contracts": [to] } }),
            );
            assert_eq!(d["risk"]["level"], "info", "{chain} {call}");
            assert_eq!(rules_of(&d), [*rule], "{chain} {call}");
            assert!(approve_and_sign(&r, account(0))["raw"].is_string());
        }
    }
    // A revoke sends nothing, and a Permit2 revoke goes only to Permit2.
    assert!(
        call(
            "build_evm",
            evm_params(
                "eip155:8453",
                me,
                nft,
                "1",
                json!({ "type": "nft_revoke", "token_id": "7" })
            )
        )
        .is_err()
    );
    assert!(
        call(
            "build_evm",
            evm_params(
                "eip155:8453",
                me,
                nft,
                "0",
                json!({ "type": "permit2_revoke", "token": token, "spender": spender })
            )
        )
        .is_err()
    );
    // Each cancel goes only to its own contract.
    for c in [
        json!({ "type": "permit2_cancel_permits", "token": token, "spender": spender, "nonce": "1" }),
        json!({ "type": "permit2_cancel_transfers", "word": "0", "mask": "1" }),
        json!({ "type": "seaport_cancel_all" }),
    ] {
        assert!(
            call("build_evm", evm_params("eip155:8453", me, nft, "0", c.clone())).is_err(),
            "{c}"
        );
    }
}

/// Run-5: on Injective's EVM, Seaport's counter can't move (BLOCKHASH is zero there), so a
/// listing ends only by `cancel(OrderComponents[])` with the order as signed. The calldata is
/// checked against `cast calldata` of the same orders.
#[test]
fn seaport_orders_cancel_one_by_one() {
    use choice_wallet_core::secp256k1::keccak256;
    let me = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
    let seaport = "0x0000000000000068F116a894984e2DB1123eB395";
    let (zero, nft, usdc, other) = (
        "0x0000000000000000000000000000000000000000",
        "0x4444444444444444444444444444444444444444",
        "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB",
    );
    let h = |b: u8| format!("0x{}{:02x}", "00".repeat(31), b);
    let listing = json!({
        "offerer": me, "zone": zero,
        "offer": [{ "itemType": 2, "token": nft, "identifierOrCriteria": "7", "startAmount": "1", "endAmount": "1" }],
        "consideration": [
            { "itemType": 0, "token": zero, "identifierOrCriteria": "0", "startAmount": "1000000000000000000", "endAmount": "1000000000000000000", "recipient": me },
            { "itemType": 1, "token": usdc, "identifierOrCriteria": 0, "startAmount": "0x2710", "endAmount": "10000", "recipient": other },
        ],
        "orderType": 0, "startTime": "1700000000", "endTime": "1800000000", "zoneHash": h(0), "salt": "0x123", "conduitKey": h(0), "counter": "0",
    });
    let second = json!({
        "offerer": me, "zone": other,
        "offer": [
            { "itemType": 3, "token": nft, "identifierOrCriteria": "9", "startAmount": "2", "endAmount": "2" },
            { "itemType": 1, "token": usdc, "identifierOrCriteria": "0", "startAmount": "5", "endAmount": "5" },
        ],
        "consideration": [],
        "orderType": "2", "startTime": "1", "endTime": "2", "zoneHash": h(0xaa), "salt": "1", "conduitKey": h(0xaa), "counter": "5",
    });
    let cancel = json!({ "type": "seaport_cancel", "orders": [listing.clone(), second] });
    for chain in ["eip155:1776", "eip155:8453"] {
        let r = ok("build_evm", evm_params(chain, me, seaport, "0", cancel.clone()))["request"].clone();
        let data = r["evm_transaction"]["tx"]["data"].as_str().unwrap().to_owned();
        let bytes = choice_wallet_core::hexutil::decode(data.trim_start_matches("0x")).unwrap();
        assert_eq!(
            choice_wallet_core::hexutil::encode(&keccak256(&bytes)),
            "ae927c3863ef4cf6e9f99c0e12c34117554fd58de82365dc8164d367c661f9ca",
            "{chain}: {data}"
        );
        let d = ok("decode", json!({ "request": r }));
        assert_eq!(d["risk"]["level"], "info", "{chain}");
        assert_eq!(rules_of(&d), ["seaport_cancel"], "{chain}");
        assert!(approve_and_sign(&r, account(0))["raw"].is_string());
    }
    // Only Seaport, only the sender's own orders, none of the coin, and orders it can read.
    let refused =
        |to: &str, amount: &str, c: Value| call("build_evm", evm_params("eip155:1776", me, to, amount, c)).is_err();
    let mut theirs = listing.clone();
    theirs["offerer"] = other.into();
    let mut odd = listing.clone();
    odd["orderType"] = 5.into();
    let mut no_salt = listing.clone();
    no_salt.as_object_mut().unwrap().remove("salt");
    for (to, amount, c) in [
        (nft, "0", cancel.clone()),
        (seaport, "1", cancel.clone()),
        (seaport, "0", json!({ "type": "seaport_cancel", "orders": [theirs] })),
        (seaport, "0", json!({ "type": "seaport_cancel", "orders": [odd] })),
        (seaport, "0", json!({ "type": "seaport_cancel", "orders": [no_salt] })),
        (seaport, "0", json!({ "type": "seaport_cancel", "orders": [] })),
        (
            seaport,
            "0",
            json!({ "type": "seaport_cancel", "orders": vec![listing.clone(); 21] }),
        ),
    ] {
        assert!(refused(to, amount, c.clone()), "{to} {amount} {c}");
    }
}

#[test]
fn own_erc1155_sends_build_and_read_as_sends() {
    let me = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
    let them = "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB";
    let nft = "0x4444444444444444444444444444444444444444";
    let r = ok(
        "build_evm",
        evm_params(
            "eip155:1776",
            me,
            them,
            "0",
            json!({ "type": "nft_transfer_1155", "collection": nft, "token_id": "7", "amount": "3" }),
        ),
    )["request"]
        .clone();
    let d = ok("decode", json!({ "request": r }));
    assert_eq!(
        d["display"]["call"],
        json!({ "type": "nft_transfer", "from": me, "to": them, "token_id": "7", "amount": "3" })
    );
    assert_eq!(d["display"]["to"], nft);
    assert_eq!(d["risk"]["level"], "info");
    assert_eq!(rules_of(&d), ["nft_send"]);
    assert!(approve_and_sign(&r, account(0))["raw"].is_string());
    // None of it, or to this account itself, isn't a send.
    let bad = |to: &str, amount: &str| {
        call(
            "build_evm",
            evm_params(
                "eip155:1776",
                me,
                to,
                "0",
                json!({ "type": "nft_transfer_1155", "collection": nft, "token_id": "7", "amount": amount }),
            ),
        )
        .is_err()
    };
    assert!(bad(them, "0") && bad(me, "1"));
}
