import React, { useState } from 'react';
import { View, Text, StyleSheet, ScrollView, Pressable } from 'react-native';

export const TrustCenterScreen: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'SECURITY' | 'PAYEES' | 'TIMELINE' | 'KYC'>('SECURITY');

  return (
    <View style={styles.container}>
      {/* Tab Navigation */}
      <View style={styles.tabBar}>
        <Pressable
          style={[styles.tabItem, activeTab === 'SECURITY' && styles.tabItemActive]}
          onPress={() => setActiveTab('SECURITY')}
        >
          <Text style={[styles.tabText, activeTab === 'SECURITY' && styles.tabTextActive]}>
            🛡️ Enclave Key
          </Text>
        </Pressable>

        <Pressable
          style={[styles.tabItem, activeTab === 'PAYEES' && styles.tabItemActive]}
          onPress={() => setActiveTab('PAYEES')}
        >
          <Text style={[styles.tabText, activeTab === 'PAYEES' && styles.tabTextActive]}>
            👥 Payees
          </Text>
        </Pressable>

        <Pressable
          style={[styles.tabItem, activeTab === 'TIMELINE' && styles.tabItemActive]}
          onPress={() => setActiveTab('TIMELINE')}
        >
          <Text style={[styles.tabText, activeTab === 'TIMELINE' && styles.tabTextActive]}>
            ⏱️ In-Flight
          </Text>
        </Pressable>

        <Pressable
          style={[styles.tabItem, activeTab === 'KYC' && styles.tabItemActive]}
          onPress={() => setActiveTab('KYC')}
        >
          <Text style={[styles.tabText, activeTab === 'KYC' && styles.tabTextActive]}>
            ⚖️ KYC Limits
          </Text>
        </Pressable>
      </View>

      <ScrollView style={styles.contentScroll} contentContainerStyle={styles.scrollContent}>
        {/* 1. SECURITY & ENCLAVE CENTER */}
        {activeTab === 'SECURITY' && (
          <View style={styles.sectionContainer}>
            <View style={styles.cardHeader}>
              <Text style={styles.cardTitle}>Hardware Enclave & Cryptographic Center</Text>
              <Text style={styles.cardSub}>Zero raw PIN transmission &bull; Dual-factor Ed25519 signatures</Text>
            </View>

            <View style={styles.statusBox}>
              <View style={styles.statusRow}>
                <Text style={styles.statusLabel}>Enclave Device Key:</Text>
                <View style={styles.activeBadge}>
                  <Text style={styles.activeText}>ACTIVE (Ed25519)</Text>
                </View>
              </View>
              <Text style={styles.statusDetail}>
                Key ID: dev_enclave_9401 &bull; Secure Enclave Hardware Binding
              </Text>
            </View>

            <View style={styles.statusBox}>
              <View style={styles.statusRow}>
                <Text style={styles.statusLabel}>Security Lockout Protection:</Text>
                <Text style={styles.statusValue}>0 / 5 Failed Attempts</Text>
              </View>
              <Text style={styles.statusDetail}>
                15-minute complete account lockout triggered upon 5 consecutive wrong PIN attempts.
              </Text>
            </View>

            <View style={styles.statusBox}>
              <View style={styles.statusRow}>
                <Text style={styles.statusLabel}>High-Value Step-Up Rule:</Text>
                <Text style={[styles.statusValue, { color: '#2563EB' }]}>&ge; ₦500,000.00</Text>
              </View>
              <Text style={styles.statusDetail}>
                Transactions exceeding ₦500,000 require secondary biometric or OTP step-up authentication.
              </Text>
            </View>
          </View>
        )}

        {/* 2. PAYEES & COOLING-OFF ADDRESS BOOK */}
        {activeTab === 'PAYEES' && (
          <View style={styles.sectionContainer}>
            <View style={styles.cardHeader}>
              <Text style={styles.cardTitle}>Beneficiary Address Book</Text>
              <Text style={styles.cardSub}>24-Hour Cooling-Off Fraud Guard &bull; OFAC Sanctions Screened</Text>
            </View>

            <View style={styles.payeeItem}>
              <View style={styles.payeeTop}>
                <Text style={styles.payeeName}>Fatima Mohammed</Text>
                <View style={styles.coolingBadge}>
                  <Text style={styles.coolingText}>COOLING-OFF (18h left)</Text>
                </View>
              </View>
              <Text style={styles.payeeDetail}>Zenith Bank &bull; 9876543210 &bull; NIP Rail</Text>
              <Text style={styles.payeeRestriction}>
                🛡️ Fraud Protection: Max ₦50,000 transfer until cooling-off expires.
              </Text>
            </View>

            <View style={styles.payeeItem}>
              <View style={styles.payeeTop}>
                <Text style={styles.payeeName}>Kolawole Sanwo</Text>
                <View style={[styles.coolingBadge, { backgroundColor: '#EAF5ED', borderColor: '#16A34A' }]}>
                  <Text style={[styles.coolingText, { color: '#16A34A' }]}>VERIFIED &bull; UNLOCKED</Text>
                </View>
              </View>
              <Text style={styles.payeeDetail}>First Bank &bull; 0123456789 &bull; Full Tier Limit</Text>
            </View>
          </View>
        )}

        {/* 3. TRANSACTION TIMELINE & IN-FLIGHT CLEARING */}
        {activeTab === 'TIMELINE' && (
          <View style={styles.sectionContainer}>
            <View style={styles.cardHeader}>
              <Text style={styles.cardTitle}>Async Partner Rail Status & Suspense</Text>
              <Text style={styles.cardSub}>Money in flight tracked via Yellow Card Payments API</Text>
            </View>

            <View style={styles.timelineItem}>
              <View style={styles.timelineStepRow}>
                <Text style={styles.stepCircleActive}>1</Text>
                <View style={styles.stepInfo}>
                  <Text style={styles.stepTitle}>Hold NGN in Escrow</Text>
                  <Text style={styles.stepSub}>Debited from User NGN Wallet &bull; Confirmed</Text>
                </View>
                <Text style={styles.stepBadge}>COMPLETED</Text>
              </View>

              <View style={styles.timelineStepRow}>
                <Text style={styles.stepCircleActive}>2</Text>
                <View style={styles.stepInfo}>
                  <Text style={styles.stepTitle}>Disburse via Yellow Card Rail</Text>
                  <Text style={styles.stepSub}>In-Flight Transit &bull; Ref: yc_tx_84920</Text>
                </View>
                <Text style={[styles.stepBadge, { backgroundColor: '#FEF3C7', color: '#D97706' }]}>PROCESSING</Text>
              </View>

              <View style={styles.timelineStepRow}>
                <Text style={styles.stepCirclePending}>3</Text>
                <View style={styles.stepInfo}>
                  <Text style={styles.stepTitle}>Settle Target USDC in Ledger</Text>
                  <Text style={styles.stepSub}>Awaiting Partner Webhook</Text>
                </View>
                <Text style={[styles.stepBadge, { backgroundColor: '#F1F5F9', color: '#64748B' }]}>QUEUED</Text>
              </View>
            </View>
          </View>
        )}

        {/* 4. KYC LIMITS */}
        {activeTab === 'KYC' && (
          <View style={styles.sectionContainer}>
            <View style={styles.cardHeader}>
              <Text style={styles.cardTitle}>Tiered Compliance Limits</Text>
              <Text style={styles.cardSub}>CBN / FATF Tier Guidelines</Text>
            </View>

            <View style={styles.tierBox}>
              <Text style={styles.tierTitle}>Tier 1 — Basic (Current)</Text>
              <Text style={styles.tierDetail}>Single: ₦50,000 &bull; Daily: ₦100,000</Text>
            </View>

            <View style={[styles.tierBox, { borderColor: '#16A34A', backgroundColor: '#F5FAF6' }]}>
              <Text style={[styles.tierTitle, { color: '#16A34A' }]}>Tier 2 — BVN / Identity Verified</Text>
              <Text style={styles.tierDetail}>Single: ₦1,000,000 &bull; Daily: ₦5,000,000</Text>
            </View>

            <View style={styles.tierBox}>
              <Text style={styles.tierTitle}>Tier 3 — Enhanced Diligence</Text>
              <Text style={styles.tierDetail}>Single: ₦20,000,000 &bull; Daily: ₦100,000,000</Text>
            </View>
          </View>
        )}
      </ScrollView>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#E8E1D3'
  },
  tabBar: {
    flexDirection: 'row',
    backgroundColor: '#FAF6EE',
    borderBottomWidth: 1.5,
    borderBottomColor: '#D8CEBE',
    paddingHorizontal: 8,
    paddingVertical: 6
  },
  tabItem: {
    flex: 1,
    paddingVertical: 8,
    alignItems: 'center',
    borderRadius: 8
  },
  tabItemActive: {
    backgroundColor: '#EAF5ED',
    borderWidth: 1,
    borderColor: '#23733A'
  },
  tabText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#5E6B7E',
    fontFamily: 'monospace'
  },
  tabTextActive: {
    color: '#16A34A'
  },
  contentScroll: {
    flex: 1
  },
  scrollContent: {
    padding: 16
  },
  sectionContainer: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1.5,
    borderColor: '#D8CEBE',
    borderRadius: 16,
    padding: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 8
  },
  cardHeader: {
    marginBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(216, 206, 190, 0.5)',
    paddingBottom: 8
  },
  cardTitle: {
    fontSize: 14,
    fontWeight: '800',
    color: '#121926'
  },
  cardSub: {
    fontSize: 10,
    color: '#5E6B7E',
    marginTop: 2
  },
  statusBox: {
    backgroundColor: '#FAF8F1',
    borderWidth: 1,
    borderColor: '#D8CEBE',
    borderRadius: 10,
    padding: 12,
    marginBottom: 10
  },
  statusRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4
  },
  statusLabel: {
    fontSize: 11,
    fontWeight: '700',
    color: '#121926'
  },
  statusValue: {
    fontSize: 11,
    fontWeight: '700',
    color: '#16A34A'
  },
  statusDetail: {
    fontSize: 9,
    color: '#5E6B7E',
    lineHeight: 13
  },
  activeBadge: {
    backgroundColor: '#EAF5ED',
    borderWidth: 1,
    borderColor: '#16A34A',
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6
  },
  activeText: {
    fontSize: 8,
    fontWeight: '800',
    color: '#16A34A'
  },
  payeeItem: {
    backgroundColor: '#FAF8F1',
    borderWidth: 1,
    borderColor: '#D8CEBE',
    borderRadius: 10,
    padding: 12,
    marginBottom: 10
  },
  payeeTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4
  },
  payeeName: {
    fontSize: 12,
    fontWeight: '700',
    color: '#121926'
  },
  coolingBadge: {
    backgroundColor: '#FEF3C7',
    borderWidth: 1,
    borderColor: '#D97706',
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6
  },
  coolingText: {
    fontSize: 8,
    fontWeight: '800',
    color: '#D97706'
  },
  payeeDetail: {
    fontSize: 10,
    color: '#5E6B7E'
  },
  payeeRestriction: {
    fontSize: 9,
    color: '#B45309',
    marginTop: 4,
    fontStyle: 'italic'
  },
  timelineItem: {
    paddingVertical: 6
  },
  timelineStepRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 14
  },
  stepCircleActive: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: '#16A34A',
    color: '#FFFFFF',
    textAlign: 'center',
    lineHeight: 22,
    fontSize: 10,
    fontWeight: '800',
    marginRight: 10
  },
  stepCirclePending: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: '#CBD5E1',
    color: '#475569',
    textAlign: 'center',
    lineHeight: 22,
    fontSize: 10,
    fontWeight: '800',
    marginRight: 10
  },
  stepInfo: {
    flex: 1
  },
  stepTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: '#121926'
  },
  stepSub: {
    fontSize: 9,
    color: '#5E6B7E'
  },
  stepBadge: {
    fontSize: 8,
    fontWeight: '800',
    backgroundColor: '#EAF5ED',
    color: '#16A34A',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4
  },
  tierBox: {
    backgroundColor: '#FAF8F1',
    borderWidth: 1,
    borderColor: '#D8CEBE',
    borderRadius: 10,
    padding: 12,
    marginBottom: 8
  },
  tierTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: '#121926'
  },
  tierDetail: {
    fontSize: 10,
    color: '#5E6B7E',
    marginTop: 2
  }
});
