import React, { useState } from 'react';
import { StyleSheet, View, Text, SafeAreaView, StatusBar, ScrollView, TextInput, Pressable } from 'react-native';
import { BanknoteCard } from './src/components/BanknoteCard.tsx';
import { TrustCenterScreen } from './src/screens/TrustCenterScreen.tsx';

export default function App() {
  const [currentScreen, setCurrentScreen] = useState<'NOTE' | 'TRUST' | 'HISTORY'>('NOTE');
  const [currency, setCurrency] = useState<'NGN' | 'USD' | 'EUR' | 'GHS' | 'KES'>('NGN');
  const [userInput, setUserInput] = useState('');
  const [messages, setMessages] = useState<Array<{ sender: 'ai' | 'user'; text: string; time: string }>>([
    {
      sender: 'ai',
      text: 'Memorandum: Welcome to trAInsact. Hold any currency and access global crypto savings & cross-border payments without seeing wallets or gas fees. State your intent below.',
      time: '12:00'
    }
  ]);

  const handleSend = () => {
    if (!userInput.trim()) return;
    const userText = userInput;
    setUserInput('');
    setMessages(prev => [...prev, { sender: 'user', text: userText, time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }]);

    // Simulate AI response
    setTimeout(() => {
      setMessages(prev => [
        ...prev,
        {
          sender: 'ai',
          text: `Action Plan Drafted: I have routed your request to convert ${currency} to USDC at audited treasury rates with dual-factor Enclave security. Tap Confirm to sign with your device passkey.`,
          time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        }
      ]);
    }, 600);
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar barStyle="dark-content" backgroundColor="#E8E1D3" />

      {/* Top Header */}
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <View style={styles.bankSeal}>
            <Text style={styles.sealSymbol}>§</Text>
          </View>
          <View>
            <Text style={styles.appName}>trAInsact</Text>
            <Text style={styles.appSubtitle}>Universal Currency Ledger</Text>
          </View>
        </View>

        <View style={styles.currencyToggle}>
          {(['NGN', 'USD', 'EUR', 'GHS', 'KES'] as const).map(c => (
            <Pressable
              key={c}
              style={[styles.toggleBtn, currency === c && styles.toggleBtnActive]}
              onPress={() => setCurrency(c)}
            >
              <Text style={[styles.toggleBtnText, currency === c && styles.toggleBtnTextActive]}>
                {c}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      {/* Main Content Area */}
      {currentScreen === 'NOTE' && (
        <ScrollView style={styles.scrollArea}>
          {/* 1. The Banknote Sight Note */}
          <BanknoteCard
            primaryBalance="500,000.00"
            currencyCode={currency}
            currencySymbol={currency === 'NGN' ? '₦' : currency === 'USD' ? '$' : currency === 'EUR' ? '€' : currency === 'GHS' ? 'GH₵' : 'KSh '}
            equivalentUsd="328.95"
            ngnBalance="₦500,000.00"
            usdcBalance="USDC 0.00"
            btcBalance="₿0.00000000"
            onPressDeposit={() => {}}
            onPressTransfer={() => {}}
            onPressLedger={() => setCurrentScreen('TRUST')}
          />

          {/* 2. Autonomous Ledger Scribe (Chat) */}
          <View style={styles.scribeCard}>
            <View style={styles.scribeHeader}>
              <View style={styles.scribePulse} />
              <Text style={styles.scribeTitle}>Autonomous Routing Scribe</Text>
              <Text style={styles.scribeSeq}>SEQ #1,409,218</Text>
            </View>

            <View style={styles.scribeMessages}>
              {messages.map((m, idx) => (
                <View
                  key={idx}
                  style={[
                    styles.msgBubble,
                    m.sender === 'user' ? styles.userBubble : styles.aiBubble
                  ]}
                >
                  <Text style={styles.msgText}>{m.text}</Text>
                  <Text style={styles.msgTime}>{m.time}</Text>
                </View>
              ))}
            </View>

            {/* Input Bar */}
            <View style={styles.inputBar}>
              <TextInput
                style={styles.textInput}
                placeholder="Inscribe financial intent..."
                placeholderTextColor="#8C7D6B"
                value={userInput}
                onChangeText={setUserInput}
                onSubmitEditing={handleSend}
              />
              <Pressable style={styles.sendBtn} onPress={handleSend}>
                <Text style={styles.sendBtnText}>&rarr;</Text>
              </Pressable>
            </View>
          </View>
        </ScrollView>
      )}

      {currentScreen === 'TRUST' && (
        <TrustCenterScreen />
      )}

      {/* Bottom Dock Navigation */}
      <View style={styles.bottomDock}>
        <Pressable
          style={styles.dockItem}
          onPress={() => setCurrentScreen('NOTE')}
        >
          <Text style={styles.dockIcon}>🏛️</Text>
          <Text style={[styles.dockLabel, currentScreen === 'NOTE' && styles.dockLabelActive]}>
            Passbook Note
          </Text>
        </Pressable>

        <Pressable
          style={styles.dockItem}
          onPress={() => setCurrentScreen('TRUST')}
        >
          <Text style={styles.dockIcon}>🛡️</Text>
          <Text style={[styles.dockLabel, currentScreen === 'TRUST' && styles.dockLabelActive]}>
            Trust & Enclave
          </Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#E8E1D3'
  },
  header: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderBottomWidth: 1.5,
    borderBottomColor: '#D8CEBE',
    backgroundColor: '#FAF6EE'
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  bankSeal: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: '#EAF5ED',
    borderWidth: 1.5,
    borderColor: '#16A34A',
    alignItems: 'center',
    justifyContent: 'center'
  },
  sealSymbol: {
    fontSize: 14,
    fontWeight: '900',
    color: '#16A34A'
  },
  appName: {
    fontSize: 14,
    fontWeight: '900',
    color: '#121926'
  },
  appSubtitle: {
    fontSize: 8,
    color: '#5E6B7E',
    fontFamily: 'monospace'
  },
  currencyToggle: {
    flexDirection: 'row',
    backgroundColor: '#E8E1D3',
    borderRadius: 12,
    padding: 2
  },
  toggleBtn: {
    paddingHorizontal: 6,
    paddingVertical: 4,
    borderRadius: 10
  },
  toggleBtnActive: {
    backgroundColor: '#FFFFFF'
  },
  toggleBtnText: {
    fontSize: 9,
    fontFamily: 'monospace',
    color: '#5E6B7E',
    fontWeight: '700'
  },
  toggleBtnTextActive: {
    color: '#16A34A'
  },
  scrollArea: {
    flex: 1
  },
  scribeCard: {
    marginHorizontal: 16,
    marginBottom: 20,
    backgroundColor: '#FFFFFF',
    borderWidth: 1.5,
    borderColor: '#D8CEBE',
    borderRadius: 16,
    overflow: 'hidden'
  },
  scribeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FAF6EE',
    borderBottomWidth: 1,
    borderBottomColor: '#D8CEBE',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 6
  },
  scribePulse: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#16A34A'
  },
  scribeTitle: {
    fontSize: 11,
    fontWeight: '800',
    color: '#121926',
    flex: 1
  },
  scribeSeq: {
    fontSize: 8,
    fontFamily: 'monospace',
    color: '#5E6B7E'
  },
  scribeMessages: {
    padding: 12,
    gap: 8,
    minHeight: 180
  },
  msgBubble: {
    padding: 10,
    borderRadius: 12,
    maxWidth: '85%'
  },
  aiBubble: {
    backgroundColor: '#FAF8F1',
    borderLeftWidth: 3,
    borderLeftColor: '#16A34A',
    alignSelf: 'flex-start'
  },
  userBubble: {
    backgroundColor: '#EAF5ED',
    alignSelf: 'flex-end'
  },
  msgText: {
    fontSize: 11,
    color: '#121926',
    lineHeight: 16
  },
  msgTime: {
    fontSize: 8,
    color: '#8C7D6B',
    textAlign: 'right',
    marginTop: 4
  },
  inputBar: {
    flexDirection: 'row',
    padding: 8,
    backgroundColor: '#FAF6EE',
    borderTopWidth: 1,
    borderTopColor: '#D8CEBE',
    gap: 8
  },
  textInput: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#D8CEBE',
    borderRadius: 18,
    paddingHorizontal: 12,
    paddingVertical: 6,
    fontSize: 11,
    color: '#121926'
  },
  sendBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#1ED760',
    alignItems: 'center',
    justifyContent: 'center'
  },
  sendBtnText: {
    fontSize: 14,
    fontWeight: '900',
    color: '#0F172A'
  },
  bottomDock: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    backgroundColor: '#EFE8DC',
    borderTopWidth: 1.5,
    borderTopColor: '#D8CEBE',
    paddingVertical: 8
  },
  dockItem: {
    alignItems: 'center',
    gap: 2
  },
  dockIcon: {
    fontSize: 18
  },
  dockLabel: {
    fontSize: 10,
    fontWeight: '700',
    color: '#5E6B7E'
  },
  dockLabelActive: {
    color: '#16A34A'
  }
});
