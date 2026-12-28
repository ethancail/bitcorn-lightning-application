// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Pays for every operation it is asked to. For the local fork only: on a real
// network anyone could empty its deposit.
struct UserOperation {
    address sender;
    uint256 nonce;
    bytes initCode;
    bytes callData;
    uint256 callGasLimit;
    uint256 verificationGasLimit;
    uint256 preVerificationGas;
    uint256 maxFeePerGas;
    uint256 maxPriorityFeePerGas;
    bytes paymasterAndData;
    bytes signature;
}

interface IEntryPoint {
    function depositTo(address account) external payable;
}

contract LocalSponsor {
    IEntryPoint private constant ENTRY_POINT = IEntryPoint(0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789);

    constructor() payable {
        ENTRY_POINT.depositTo{value: msg.value}(address(this));
    }

    function validatePaymasterUserOp(UserOperation calldata op, bytes32, uint256)
        external
        view
        returns (bytes memory context, uint256 validationData)
    {
        require(msg.sender == address(ENTRY_POINT), "only EntryPoint");
        // Like Coinbase's: the time its yes ends is right after its address. EntryPoint reads it from bit 160 up.
        return ("", uint256(uint48(bytes6(op.paymasterAndData[20:26]))) << 160);
    }
}
