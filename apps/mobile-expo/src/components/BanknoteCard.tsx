import React, { useEffect } from 'react';
import { View, Text, StyleSheet, Pressable } from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withRepeat,
  withTiming,
  Easing,
  interpolate
} from 'react-native-reanimated';

export interface BanknoteCardProps {
  primaryBalance: string;
  currencyCode: string;
  currencySymbol: string;
  equivalentUsd: string;
  ngnBalance: string;
  usdcBalance: string;
  btcBalance: string;
  onPressDeposit?: () => void;
  onPressTransfer?: () => void;
  onPressLedger?: () => void;
}

export const BanknoteCard: React.FC<BanknoteCardProps> = ({
  primaryBalance,
  currencyCode,
  currencySymbol,
  equivalentUsd,
  ngnBalance,
  usdcBalance,
  btcBalance,
  onPressDeposit,
  onPressTransfer,
  onPressLedger
}) => {
  // Continuous holographic glass sweep shine animation
  const sweepProgress = useSharedValue(0);

  useEffect(() => {
    sweepProgress.value = withRepeat(
      withTiming(1, { duration: 3200, easing: Easing.bezier(0.16, 1, 0.3, 1) }),
      -1,
      false
    );
  }, []);

  const animatedShineStyle = useAnimatedStyle(() => {
    const translateX = interpolate(sweepProgress.value, [0, 1], [-250, 450]);
    return {
      transform: [{ translateX }, { skewX: '-25deg' }]
    };
  });

  return (
    <View style={styles.cardContainer}>
      <View style={styles.banknoteOuter}>
        <View style={styles.banknoteInner}>
          {/* Animated Holographic Glass Sweep Layer */}
          <Animated.View style={[styles.holographicSweep, animatedShineStyle]} pointerEvents="none" />

          {/* Security Thread Strip */}
          <View style={styles.securityThread} />

          {/* Header Serial & Legal Specie Text */}
          <View style={styles.headerRow}>
            <Text style={styles.serialText}>SERIES 2026 / NO. TR-94021</Text>
            <View style={styles.specieBadge}>
              <Text style={styles.specieText}>LEGAL SPECIE</Text>
            </View>
          </View>

          {/* Title Banner */}
          <View style={styles.titleRow}>
            <Text style={styles.bankTitle}>CENTRAL CLEARING NOTE</Text>
            <Text style={styles.bankSubTitle}>Autonomous Multi-Asset Fiat & Stablecoin Vault</Text>
          </View>

          {/* Primary Banknote Denomination (The Money) */}
          <View style={styles.denominationSection}>
            <Text style={styles.currencySymbol}>{currencySymbol}</Text>
            <Text style={styles.balanceAmount}>{primaryBalance}</Text>
          </View>

          <Text style={styles.equivalentText}>
            ≈ ${equivalentUsd} USD &bull; Realtime Treasury Rate
          </Text>

          {/* Triple Ledger Reserves Sub-Row */}
          <View style={styles.reservesRow}>
            <View style={styles.reservePill}>
              <Text style={styles.reserveLabel}>LOCAL {currencyCode}</Text>
              <Text style={styles.reserveValue} numberOfLines={1}>
                {currencySymbol}{primaryBalance}
              </Text>
            </View>

            <View style={[styles.reservePill, styles.reservePillUsdc]}>
              <Text style={[styles.reserveLabel, { color: '#16A34A' }]}>VAULT USDC</Text>
              <Text style={[styles.reserveValue, { color: '#16A34A' }]} numberOfLines={1}>
                {usdcBalance}
              </Text>
            </View>

            <View style={[styles.reservePill, styles.reservePillBtc]}>
              <Text style={[styles.reserveLabel, { color: '#2563EB' }]}>CORE BTC</Text>
              <Text style={[styles.reserveValue, { color: '#1E3A8A' }]} numberOfLines={1}>
                {btcBalance}
              </Text>
            </View>
          </View>

          {/* Banknote Seal & Endorsement Footer */}
          <View style={styles.footerRow}>
            <Text style={styles.footerText}>Endorsement: F. Adeyemi</Text>
            <Text style={[styles.footerText, { color: '#16A34A', fontWeight: 'bold' }]}>
              ★ UNIVERSAL SIGHT NOTE ★
            </Text>
            <Text style={styles.footerText}>Audited: trAInsact</Text>
          </View>
        </View>
      </View>

      {/* Action Buttons Below Note */}
      <View style={styles.actionBar}>
        <Pressable style={[styles.actionBtn, styles.btnDeposit]} onPress={onPressDeposit}>
          <Text style={styles.btnTextDark}>+ Deposit</Text>
        </Pressable>

        <Pressable style={[styles.actionBtn, styles.btnSend]} onPress={onPressTransfer}>
          <Text style={styles.btnTextLight}>&rarr; Transfer</Text>
        </Pressable>

        <Pressable style={[styles.actionBtn, styles.btnLedger]} onPress={onPressLedger}>
          <Text style={styles.btnTextDark}>📜 Ledger</Text>
        </Pressable>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  cardContainer: {
    marginVertical: 12,
    marginHorizontal: 16
  },
  banknoteOuter: {
    backgroundColor: '#F5FAF6',
    borderRadius: 20,
    borderWidth: 2,
    borderColor: '#23733A',
    padding: 3,
    shadowColor: '#23733A',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.18,
    shadowRadius: 16,
    elevation: 8,
    overflow: 'hidden'
  },
  banknoteInner: {
    backgroundColor: '#F7FCF8',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(35, 115, 58, 0.35)',
    padding: 16,
    position: 'relative',
    overflow: 'hidden'
  },
  holographicSweep: {
    position: 'absolute',
    top: -50,
    bottom: -50,
    width: 90,
    backgroundColor: 'rgba(255, 255, 255, 0.45)',
    shadowColor: '#1ED760',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.8,
    shadowRadius: 20,
    zIndex: 10
  },
  securityThread: {
    position: 'absolute',
    right: '28%',
    top: 0,
    bottom: 0,
    width: 6,
    backgroundColor: 'rgba(30, 215, 96, 0.25)',
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderColor: 'rgba(35, 115, 58, 0.4)',
    borderStyle: 'dashed'
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6
  },
  serialText: {
    fontSize: 9,
    fontFamily: 'monospace',
    color: '#12381E',
    letterSpacing: 1,
    fontWeight: '700'
  },
  specieBadge: {
    backgroundColor: '#EAF5ED',
    borderWidth: 1,
    borderColor: '#23733A',
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 8
  },
  specieText: {
    fontSize: 8,
    fontFamily: 'monospace',
    color: '#16A34A',
    fontWeight: '800'
  },
  titleRow: {
    alignItems: 'center',
    marginBottom: 10
  },
  bankTitle: {
    fontSize: 14,
    fontWeight: '900',
    color: '#12381E',
    letterSpacing: 2
  },
  bankSubTitle: {
    fontSize: 9,
    color: '#5E6B7E',
    marginTop: 1
  },
  denominationSection: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'center',
    marginVertical: 4
  },
  currencySymbol: {
    fontSize: 22,
    fontWeight: '700',
    color: '#12381E',
    marginRight: 4
  },
  balanceAmount: {
    fontSize: 34,
    fontWeight: '900',
    color: '#121926',
    letterSpacing: -0.5
  },
  equivalentText: {
    textAlign: 'center',
    fontSize: 11,
    color: '#5E6B7E',
    marginBottom: 12
  },
  reservesRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 6,
    marginVertical: 6
  },
  reservePill: {
    flex: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.9)',
    borderWidth: 1,
    borderColor: '#D8CEBE',
    borderRadius: 8,
    padding: 6
  },
  reservePillUsdc: {
    borderColor: 'rgba(22, 163, 74, 0.4)'
  },
  reservePillBtc: {
    borderColor: 'rgba(37, 99, 235, 0.4)'
  },
  reserveLabel: {
    fontSize: 8,
    fontWeight: '700',
    color: '#5E6B7E'
  },
  reserveValue: {
    fontSize: 11,
    fontWeight: '700',
    color: '#12381E',
    marginTop: 2
  },
  footerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 10,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: 'rgba(216, 206, 190, 0.6)'
  },
  footerText: {
    fontSize: 8,
    color: '#5E6B7E',
    fontFamily: 'monospace'
  },
  actionBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 10
  },
  actionBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 4,
    elevation: 2
  },
  btnDeposit: {
    backgroundColor: '#1ED760'
  },
  btnSend: {
    backgroundColor: '#2563EB'
  },
  btnLedger: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1.5,
    borderColor: '#D8CEBE'
  },
  btnTextDark: {
    fontSize: 12,
    fontWeight: '700',
    color: '#0F172A'
  },
  btnTextLight: {
    fontSize: 12,
    fontWeight: '700',
    color: '#FFFFFF'
  }
});
